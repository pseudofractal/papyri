//! Per-user control socket used by the `papyri ctl` CLI and editor integrations.
//!
//! The socket carries newline-delimited JSON. Requests are forwarded to the
//! top-level host webview, which owns document and view state; a few methods
//! that only need the native window are handled here. Events are pushed to
//! subscribed connections as `{"event": "...", "data": ...}` lines.

use crate::platform::control::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
  collections::HashMap,
  fs,
  io::{BufRead, BufReader, Read, Write},
  path::{Path, PathBuf},
  sync::{
    atomic::{AtomicU64, Ordering},
    mpsc, Condvar, Mutex,
  },
  thread,
  time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};

/// Keep in sync with `CONTROL_PROTOCOL` in `src/lib/control.ts`.
pub const PROTOCOL_VERSION: u64 = 1;
pub const REQUEST_EVENT: &str = "papyri-control-request";
/// Document overlays are sent as one JSON request. Keep enough headroom for
/// an 8 MiB document plus JSON escaping and protocol fields.
/// Keep in sync with `MAX_ATTACHMENT_REQUEST_BYTES` in `src/lib/limits.ts` and
/// `max_request_bytes` in `editors/nvim/lua/papyri/config.lua`.
const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
const MAX_EVENT_BYTES: usize = 1024 * 1024;

/// Read one request line while bounding the allocation before `read_line`.
/// Bytes are used so a multi-byte character split at the cap is reported as an
/// oversized request rather than an I/O error.
fn read_request_line(reader: &mut impl BufRead, buffer: &mut Vec<u8>) -> std::io::Result<usize> {
  reader
    .by_ref()
    .take((MAX_REQUEST_BYTES + 1) as u64)
    .read_until(b'\n', buffer)
}
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const RESPONSE_GRACE: Duration = Duration::from_secs(5);
const READY_TIMEOUT: Duration = Duration::from_secs(20);
const SUBSCRIBER_QUEUE: usize = 256;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Request {
  #[serde(default)]
  pub id: Value,
  pub method: String,
  #[serde(default)]
  pub params: Value,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub timeout_ms: Option<u64>,
  /// Required when the platform transport is a loopback socket.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub token: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Response {
  pub id: Value,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub result: Option<Value>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<ProtocolError>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ProtocolError {
  pub code: String,
  pub message: String,
}

impl ProtocolError {
  fn new(code: &str, message: impl Into<String>) -> Self {
    Self {
      code: code.into(),
      message: message.into(),
    }
  }
}

impl std::fmt::Display for ProtocolError {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    write!(formatter, "{}", self.message)
  }
}

impl std::error::Error for ProtocolError {}

#[derive(Debug)]
struct Reply {
  result: Option<Value>,
  error: Option<ProtocolError>,
}

impl Reply {
  fn success(result: Value) -> Self {
    Self {
      result: Some(result),
      error: None,
    }
  }

  fn failure(code: &str, message: impl Into<String>) -> Self {
    Self {
      result: None,
      error: Some(ProtocolError::new(code, message)),
    }
  }
}

struct Subscriber {
  connection: u64,
  events: Option<Vec<String>>,
  sender: mpsc::SyncSender<String>,
}

pub struct ControlState {
  pending: Mutex<HashMap<u64, mpsc::SyncSender<Reply>>>,
  subscribers: Mutex<Vec<Subscriber>>,
  next_request: AtomicU64,
  next_connection: AtomicU64,
  ready: Mutex<bool>,
  ready_signal: Condvar,
}

impl Default for ControlState {
  fn default() -> Self {
    Self {
      pending: Mutex::new(HashMap::new()),
      subscribers: Mutex::new(Vec::new()),
      next_request: AtomicU64::new(1),
      next_connection: AtomicU64::new(1),
      ready: Mutex::new(false),
      ready_signal: Condvar::new(),
    }
  }
}

fn lock_mutex<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
  mutex
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl ControlState {
  pub fn mark_ready(&self) {
    *lock_mutex(&self.ready) = true;
    self.ready_signal.notify_all();
  }

  fn is_ready(&self) -> bool {
    *lock_mutex(&self.ready)
  }

  fn wait_ready(&self, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut ready = lock_mutex(&self.ready);
    while !*ready {
      let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
        return false;
      };
      let (guard, result) = self
        .ready_signal
        .wait_timeout(ready, remaining)
        .unwrap_or_else(|poisoned| poisoned.into_inner());
      ready = guard;
      if result.timed_out() && !*ready {
        return false;
      }
    }
    true
  }

  fn take_reply(&self, id: u64) -> Option<mpsc::SyncSender<Reply>> {
    lock_mutex(&self.pending).remove(&id)
  }

  fn broadcast(&self, event: &str, line: String) -> usize {
    let mut subscribers = lock_mutex(&self.subscribers);
    // A subscriber that cannot keep up is dropped from the event stream rather
    // than blocking other clients or the app. It can reconnect and resubscribe.
    subscribers.retain(|subscriber| {
      if !event_matches(&subscriber.events, event) {
        return true;
      }
      subscriber.sender.try_send(line.clone()).is_ok()
    });
    subscribers.len()
  }
}

fn event_matches(filter: &Option<Vec<String>>, event: &str) -> bool {
  filter
    .as_ref()
    .is_none_or(|events| events.iter().any(|name| name == event))
}

pub fn socket_path() -> PathBuf {
  crate::platform::control::endpoint_path()
}

fn prepare_socket_path(path: &Path) -> Result<(), String> {
  crate::platform::control::prepare_endpoint(path)
}

/// Start the control socket. A stale socket from a crashed process is replaced.
pub fn start(app: AppHandle) -> Result<PathBuf, String> {
  let path = socket_path();
  prepare_socket_path(&path)?;
  if path.exists() {
    if crate::platform::control::is_running(&path) {
      return Err(format!("Another Papyri instance owns {}", path.display()));
    }
    let _ = fs::remove_file(&path);
  }
  let listener = crate::platform::control::bind(&path)?;
  let thread_app = app.clone();
  thread::Builder::new()
    .name("papyri-control".into())
    .spawn(move || loop {
      let stream = match listener.accept() {
        Ok(stream) => stream,
        Err(_) => break,
      };
      let connection_app = thread_app.clone();
      let _ = thread::Builder::new()
        .name("papyri-control-client".into())
        .spawn(move || handle_connection(connection_app, stream));
    })
    .map_err(|error| format!("Could not start the control listener: {error}"))?;
  Ok(path)
}

pub fn is_running() -> bool {
  crate::platform::control::is_running(&socket_path())
}

pub fn connect(wait: Duration) -> Result<Connection, String> {
  crate::platform::control::connect(&socket_path(), wait)
}

/// The token a client must present for the loopback transport.
pub fn request_token() -> Option<String> {
  crate::platform::control::request_token()
}

pub fn send_request(stream: &mut Connection, request: &Request) -> Result<(), String> {
  let mut request = request.clone();
  if request.token.is_none() {
    request.token = request_token();
  }
  let line = serde_json::to_string(&request).map_err(|error| error.to_string())?;
  if line.len() > MAX_REQUEST_BYTES {
    return Err("Control request is too large.".into());
  }
  writeln!(stream, "{line}")
    .and_then(|()| stream.flush())
    .map_err(|error| format!("Could not write the control request: {error}"))
}

/// Send one request with an explicit response timeout.
pub fn request_with_timeout(
  method: &str,
  params: Value,
  wait: Duration,
  timeout: Duration,
) -> Result<Value, ProtocolError> {
  let mut stream = connect(wait).map_err(|message| ProtocolError::new("unavailable", message))?;
  stream
    .set_read_timeout(Some(timeout + RESPONSE_GRACE))
    .map_err(|error| ProtocolError::new("io-error", error.to_string()))?;
  send_request(
    &mut stream,
    &Request {
      id: json!(1),
      method: method.to_string(),
      params,
      timeout_ms: Some(timeout.as_millis().min(u64::MAX as u128) as u64),
      token: None,
    },
  )
  .map_err(|message| ProtocolError::new("io-error", message))?;
  let mut reader = BufReader::new(stream);
  let mut line = String::new();
  reader.read_line(&mut line).map_err(|error| {
    ProtocolError::new(
      "io-error",
      format!("Could not read the control response: {error}"),
    )
  })?;
  let response: Response = serde_json::from_str(line.trim()).map_err(|error| {
    ProtocolError::new(
      "protocol-error",
      format!("Invalid control response: {error}"),
    )
  })?;
  if let Some(error) = response.error {
    return Err(error);
  }
  Ok(response.result.unwrap_or(Value::Null))
}

fn handle_connection(app: AppHandle, stream: Connection) {
  let connection = app
    .state::<ControlState>()
    .next_connection
    .fetch_add(1, Ordering::Relaxed);
  // Responses use blocking sends so a full event queue cannot drop them.
  // Broadcast events use try_send instead, disconnecting slow subscribers.
  let (sender, receiver) = mpsc::sync_channel::<String>(SUBSCRIBER_QUEUE);
  let writer_stream = match stream.try_clone() {
    Ok(stream) => stream,
    Err(_) => return,
  };
  let writer = thread::Builder::new()
    .name("papyri-control-writer".into())
    .spawn(move || {
      let mut writer = writer_stream;
      for line in receiver {
        if writeln!(writer, "{line}")
          .and_then(|()| writer.flush())
          .is_err()
        {
          break;
        }
      }
    });
  let mut reader = BufReader::new(stream);
  let mut buffer = Vec::new();
  loop {
    buffer.clear();
    // Bound the buffer before reading can grow it: a same-user client must not
    // be able to allocate an unbounded request line.
    match read_request_line(&mut reader, &mut buffer) {
      Ok(0) | Err(_) => break,
      Ok(_) => {}
    }
    if buffer.len() > MAX_REQUEST_BYTES {
      // The reader caps the line before JSON parsing, so an oversized line may
      // be truncated and its id cannot be recovered here. Clients treat a
      // null-id `request-too-large` response as terminal for the connection.
      let _ = sender.send(response_line(
        Value::Null,
        Reply::failure(
          "request-too-large",
          format!(
            "Control request exceeds {} MiB.",
            MAX_REQUEST_BYTES / (1024 * 1024)
          ),
        ),
      ));
      break;
    }
    let line = String::from_utf8_lossy(&buffer);
    let request: Request = match serde_json::from_str(line.trim()) {
      Ok(request) => request,
      Err(error) => {
        let _ = sender.send(response_line(
          Value::Null,
          Reply::failure("bad-request", format!("Invalid JSON request: {error}")),
        ));
        continue;
      }
    };
    if !crate::platform::control::authorize(request.token.as_deref()) {
      let _ = sender.send(response_line(
        request.id.clone(),
        Reply::failure("unauthorized", "The control request token is invalid."),
      ));
      break;
    }
    if request.id.is_null() {
      // Keep JSON-RPC-style clients working while still returning an id.
      let _ = sender.send(response_line(
        Value::Null,
        Reply::failure("bad-request", "Requests need an id."),
      ));
      continue;
    }
    match request.method.as_str() {
      "ping" => {
        let state = app.state::<ControlState>();
        let result = json!({
          "app": "papyri",
          "version": env!("CARGO_PKG_VERSION"),
          "build": env!("PAPYRI_BUILD_COMMIT"),
          "protocol": PROTOCOL_VERSION,
          "pid": std::process::id(),
          "socket": socket_path().to_string_lossy(),
          "ready": state.is_ready(),
        });
        let _ = sender.send(response_line(request.id, Reply::success(result)));
      }
      "subscribe" => match parse_subscription(&request.params) {
        Ok(events) => {
          let reply = dispatch(&app, "state", json!({}), REQUEST_TIMEOUT);
          if let Some(error) = reply.error {
            let _ = sender.send(response_line(
              request.id,
              Reply {
                result: None,
                error: Some(error),
              },
            ));
            continue;
          }
          // Queue the response before registering so the first line a client
          // reads is always the subscription reply, not a concurrent event.
          let _ = sender.send(response_line(
            request.id,
            Reply::success(json!({
              "subscribed": true,
              "state": reply.result.unwrap_or(Value::Null),
            })),
          ));
          let state = app.state::<ControlState>();
          {
            let mut subscribers = lock_mutex(&state.subscribers);
            // Re-subscribing replaces the connection's filter instead of
            // delivering every matching event once per subscription.
            subscribers.retain(|subscriber| subscriber.connection != connection);
            subscribers.push(Subscriber {
              connection,
              events,
              sender: sender.clone(),
            });
          }
        }
        Err(error) => {
          let _ = sender.send(response_line(
            request.id,
            Reply {
              result: None,
              error: Some(error),
            },
          ));
        }
      },
      "unsubscribe" => {
        if let Ok(mut subscribers) = app.state::<ControlState>().subscribers.lock() {
          subscribers.retain(|subscriber| subscriber.connection != connection);
        }
        let _ = sender.send(response_line(
          request.id,
          Reply::success(json!({ "subscribed": false })),
        ));
      }
      "raise" => {
        let result = match app.get_webview_window("main") {
          Some(window) => {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            Ok(json!({ "raised": true }))
          }
          None => Err("The main window is unavailable.".to_string()),
        };
        let reply = match result {
          Ok(value) => Reply::success(value),
          Err(message) => Reply::failure("window-unavailable", message),
        };
        let _ = sender.send(response_line(request.id, reply));
      }
      "quit" => {
        let readiness = dispatch(&app, "prepare-quit", json!({}), REQUEST_TIMEOUT);
        if readiness.error.is_some() {
          let _ = sender.send(response_line(request.id, readiness));
          continue;
        }
        let _ = sender.send(response_line(
          request.id,
          Reply::success(json!({ "quitting": true })),
        ));
        let app = app.clone();
        thread::spawn(move || {
          thread::sleep(Duration::from_millis(50));
          app.exit(0);
        });
        break;
      }
      _ => {
        let trace_typst = std::env::var_os("PAPYRI_TYPST_TRACE").is_some_and(|value| value == "1")
          && matches!(request.method.as_str(), "preview.attach" | "preview.update");
        let request_started = Instant::now();
        let reply = dispatch(
          &app,
          &request.method,
          request.params,
          request_timeout(request.timeout_ms),
        );
        if trace_typst {
          eprintln!(
            "PAPYRI_TYPST_TRACE control-{} {:.3}",
            request.method,
            request_started.elapsed().as_secs_f64() * 1000.0
          );
        }
        let _ = sender.send(response_line(request.id, reply));
      }
    }
  }
  if let Ok(mut subscribers) = app.state::<ControlState>().subscribers.lock() {
    subscribers.retain(|subscriber| subscriber.connection != connection);
  }
  drop(sender);
  if let Ok(writer) = writer {
    let _ = writer.join();
  }
}

fn parse_subscription(params: &Value) -> Result<Option<Vec<String>>, ProtocolError> {
  let Some(events) = params.get("events") else {
    return Ok(None);
  };
  if events.is_null() {
    return Ok(None);
  }
  let Value::Array(items) = events else {
    return Err(ProtocolError::new(
      "bad-params",
      "`events` must be an array of event names.",
    ));
  };
  if items.len() > 32 {
    return Err(ProtocolError::new(
      "bad-params",
      "At most 32 event names can be subscribed.",
    ));
  }
  let mut events = Vec::with_capacity(items.len());
  for item in items {
    let Some(name) = item.as_str() else {
      return Err(ProtocolError::new(
        "bad-params",
        "Event names must be strings.",
      ));
    };
    if name.is_empty() || name.len() > 64 {
      return Err(ProtocolError::new(
        "bad-params",
        "Event names must be 1-64 characters.",
      ));
    }
    events.push(name.to_string());
  }
  Ok(Some(events))
}

fn response_line(id: Value, reply: Reply) -> String {
  serde_json::to_string(&Response {
    id,
    result: reply.result,
    error: reply.error,
  })
  .unwrap_or_else(|_| {
    r#"{"id":null,"error":{"code":"serialization","message":"Could not encode the response."}}"#
      .into()
  })
}

fn unix_millis() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map_or(0, |duration| duration.as_millis() as u64)
}

fn request_timeout(value: Option<u64>) -> Duration {
  let millis = value
    .unwrap_or(REQUEST_TIMEOUT.as_millis() as u64)
    .clamp(1_000, 24 * 60 * 60 * 1_000);
  Duration::from_millis(millis)
}

fn dispatch(app: &AppHandle, method: &str, params: Value, timeout: Duration) -> Reply {
  if method.is_empty() || method.len() > 64 {
    return Reply::failure("bad-method", "Method names must be 1-64 characters.");
  }
  let state = app.state::<ControlState>();
  if !state.wait_ready(READY_TIMEOUT) {
    return Reply::failure(
      "not-ready",
      "The Papyri window is still starting or is unresponsive.",
    );
  }
  let request = state.next_request.fetch_add(1, Ordering::Relaxed);
  let (sender, receiver) = mpsc::sync_channel(1);
  lock_mutex(&state.pending).insert(request, sender);
  let deadline = unix_millis().saturating_add(timeout.as_millis() as u64);
  let event = json!({
    "id": request,
    "method": method,
    "params": params,
    "deadline": deadline,
  });
  if let Err(error) = app.emit_to("main", REQUEST_EVENT, event) {
    let _ = state.take_reply(request);
    return Reply::failure("window-unavailable", error.to_string());
  }
  match receiver.recv_timeout(timeout) {
    Ok(reply) => reply,
    Err(_) => {
      let _ = state.take_reply(request);
      Reply::failure(
        "timeout",
        format!(
          "Papyri did not respond to `{method}` within {} seconds.",
          timeout.as_secs()
        ),
      )
    }
  }
}

pub fn request_window_close(app: AppHandle) {
  thread::spawn(move || {
    let reply = dispatch(&app, "prepare-window-close", json!({}), REQUEST_TIMEOUT);
    if reply.error.is_none() {
      app.exit(0);
    }
  });
}

#[tauri::command]
pub fn control_ready(state: tauri::State<ControlState>) {
  state.mark_ready();
}

#[tauri::command]
pub fn control_respond(
  state: tauri::State<ControlState>,
  id: u64,
  ok: bool,
  result: Value,
  error: Option<String>,
  code: Option<String>,
) -> bool {
  let reply = if ok {
    Reply::success(result)
  } else {
    Reply::failure(
      code.as_deref().unwrap_or("app-error"),
      error.unwrap_or_else(|| "The Papyri window rejected the request.".into()),
    )
  };
  state
    .take_reply(id)
    .is_some_and(|sender| sender.send(reply).is_ok())
}

#[tauri::command]
pub fn control_emit(
  state: tauri::State<ControlState>,
  event: String,
  data: Value,
) -> Result<usize, String> {
  if event.is_empty()
    || event.len() > 64
    || !event
      .bytes()
      .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
  {
    return Err("Invalid control event name.".into());
  }
  let line = serde_json::to_string(&json!({ "event": event, "data": data }))
    .map_err(|error| error.to_string())?;
  if line.len() > MAX_EVENT_BYTES {
    return Err(format!(
      "Control event exceeds {} MiB.",
      MAX_EVENT_BYTES / (1024 * 1024)
    ));
  }
  Ok(state.broadcast(&event, line))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn matches_event_filters() {
    assert!(event_matches(&None, "state"));
    assert!(event_matches(
      &Some(vec!["state".to_string(), "headings".to_string()]),
      "headings"
    ));
    assert!(!event_matches(&Some(vec!["state".to_string()]), "headings"));
  }

  #[test]
  fn parses_subscription_filters() {
    let events = parse_subscription(&json!({ "events": ["state", "headings"] })).unwrap();
    assert_eq!(
      events,
      Some(vec!["state".to_string(), "headings".to_string()])
    );
    assert!(parse_subscription(&json!({})).unwrap().is_none());
    assert!(parse_subscription(&json!({ "events": "state" })).is_err());
    assert!(parse_subscription(&json!({ "events": [""] })).is_err());
    assert!(parse_subscription(&json!({ "events": vec!["x"; 33] })).is_err());
  }

  #[test]
  fn round_trips_requests_and_responses() {
    let request: Request = serde_json::from_str(r#"{"id":7,"method":"ping","params":{}}"#).unwrap();
    assert_eq!(request.method, "ping");
    assert_eq!(request.id, json!(7));
    let line = response_line(json!(7), Reply::success(json!({ "ok": true })));
    let response: Response = serde_json::from_str(&line).unwrap();
    assert_eq!(response.id, json!(7));
    assert_eq!(response.result, Some(json!({ "ok": true })));
    assert!(response.error.is_none());
  }

  #[test]
  fn caps_oversized_request_lines() {
    let mut input = std::io::Cursor::new(vec![b'x'; MAX_REQUEST_BYTES + 1024]);
    let mut buffer = Vec::new();
    let read = read_request_line(&mut input, &mut buffer).unwrap();
    assert_eq!(read, MAX_REQUEST_BYTES + 1);
    assert_eq!(buffer.len(), MAX_REQUEST_BYTES + 1);
  }

  #[test]
  fn caps_multibyte_request_lines_without_io_error() {
    let mut input = std::io::Cursor::new([0xC3, 0xA9].repeat(MAX_REQUEST_BYTES / 2 + 2));
    let mut buffer = Vec::new();
    let read = read_request_line(&mut input, &mut buffer).unwrap();
    assert_eq!(read, MAX_REQUEST_BYTES + 1);
    assert_eq!(buffer.len(), MAX_REQUEST_BYTES + 1);
  }

  #[test]
  fn oversized_document_request_fits_transport_budget() {
    let text = "x".repeat(8 * 1024 * 1024);
    let request = json!({
      "id": 1,
      "method": "preview.update",
      "params": {
        "owner": "test",
        "revision": 1,
        "documents": [{ "path": "/notes.md", "text": text }]
      }
    });
    let line = serde_json::to_string(&request).unwrap();
    assert!(line.len() < MAX_REQUEST_BYTES);
  }

  #[test]
  fn reports_protocol_errors() {
    let line = response_line(
      json!("abc"),
      Reply::failure("app-error", "No document is open."),
    );
    let response: Response = serde_json::from_str(&line).unwrap();
    assert_eq!(response.id, json!("abc"));
    let error = response.error.unwrap();
    assert_eq!(error.code, "app-error");
    assert_eq!(error.message, "No document is open.");
  }
}
