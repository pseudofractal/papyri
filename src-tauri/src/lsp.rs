//! Managed local language servers. Only the host may start or communicate with them.
use crate::lsp_protocol;
use serde::Serialize;
use std::{
  collections::HashMap,
  io::BufReader,
  path::Path,
  process::{Child, ChildStdin, Command, Stdio},
  sync::{
    atomic::{AtomicU64, Ordering},
    Arc, LazyLock, Mutex,
  },
  thread,
  time::Instant,
};
use tauri::ipc::Channel;

const MAX_SERVERS: usize = 8;
static TYPST_UPDATE_STARTED: LazyLock<Mutex<HashMap<u64, Instant>>> =
  LazyLock::new(|| Mutex::new(HashMap::new()));
static TYPST_REQUEST_STARTED: LazyLock<Mutex<HashMap<(u64, String), (&'static str, Instant)>>> =
  LazyLock::new(|| Mutex::new(HashMap::new()));
static TYPST_PREVIEW_STARTED: LazyLock<Mutex<HashMap<u64, Instant>>> =
  LazyLock::new(|| Mutex::new(HashMap::new()));

fn trace_typst_event(stage: &str, elapsed_ms: f64) {
  if std::env::var_os("PAPYRI_TYPST_TRACE").is_some_and(|value| value == "1") {
    eprintln!("PAPYRI_TYPST_TRACE {stage} {elapsed_ms:.3}");
  }
}

fn message_method(message: &str) -> Option<String> {
  serde_json::from_str::<serde_json::Value>(message)
    .ok()?
    .get("method")?
    .as_str()
    .map(str::to_owned)
}

fn message_id(message: &str) -> Option<String> {
  let id = serde_json::from_str::<serde_json::Value>(message)
    .ok()?
    .get("id")?
    .clone();
  match id {
    serde_json::Value::String(value) => Some(value),
    serde_json::Value::Number(value) => Some(value.to_string()),
    _ => None,
  }
}

fn response_id(message: &str) -> Option<String> {
  let response = serde_json::from_str::<serde_json::Value>(message).ok()?;
  if response.get("method").is_some()
    || !(response.get("result").is_some() || response.get("error").is_some())
  {
    return None;
  }
  message_id(message)
}

fn traced_request(message: &str) -> Option<(String, &'static str)> {
  let request = serde_json::from_str::<serde_json::Value>(message).ok()?;
  let stage = match request.get("method")?.as_str()? {
    "initialize" => "lsp-initialize-response",
    "workspace/executeCommand"
      if request
        .pointer("/params/command")
        .and_then(|value| value.as_str())
        == Some("tinymist.doStartPreview") =>
    {
      "preview-start-response"
    }
    _ => return None,
  };
  Some((message_id(message)?, stage))
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", content = "value", rename_all = "lowercase")]
pub enum ServerEvent {
  Message(String),
  Closed(String),
}

struct Server {
  child: Child,
  stdin: Arc<Mutex<ChildStdin>>,
  language: String,
}

impl Drop for Server {
  fn drop(&mut self) {
    let _ = self.child.kill();
    let _ = self.child.wait();
  }
}

#[derive(Default)]
pub struct ServerState {
  next_id: AtomicU64,
  servers: Mutex<HashMap<u64, Server>>,
}

fn server_command(language: &str) -> Result<(&'static str, &'static [&'static str]), String> {
  match language {
    "markdown" => Ok(("marksman", &["server"])),
    "typst" => Ok(("tinymist", &[])),
    "latex" => Ok(("texlab", &[])),
    _ => Err("Unsupported language server".into()),
  }
}

fn server_executable<'a>(program: &'a str, configured: &'a str) -> Result<&'a Path, String> {
  if configured.is_empty() {
    return Ok(Path::new(program));
  }
  let path = Path::new(configured);
  if !path.is_absolute() || !crate::executables::is_executable(path) {
    return Err(format!(
      "Configured {program} path is not an absolute executable file: {configured}"
    ));
  }
  Ok(path)
}

#[tauri::command]
pub fn lsp_start(
  state: tauri::State<'_, ServerState>,
  language: String,
  directory: String,
  server_path: String,
  events: Channel<ServerEvent>,
) -> Result<u64, String> {
  let (program, args) = server_command(&language)?;
  let executable = server_executable(program, &server_path)?;
  let directory = Path::new(&directory)
    .canonicalize()
    .map_err(|error| format!("Language server directory: {error}"))?;
  if !directory.is_dir() {
    return Err("Language server directory is not a directory".into());
  }
  let mut servers = state
    .servers
    .lock()
    .map_err(|_| "Language server state is unavailable")?;
  if servers.len() >= MAX_SERVERS {
    return Err("Too many language servers are running".into());
  }
  let process_spawn_started = Instant::now();
  let mut child = Command::new(executable)
    .args(args)
    .current_dir(directory)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .spawn()
    .map_err(|error| format!("Could not start {program}: {error}"))?;
  if language == "typst" {
    trace_typst_event(
      "lsp-process-spawn",
      process_spawn_started.elapsed().as_secs_f64() * 1000.0,
    );
  }
  let stdin = child
    .stdin
    .take()
    .ok_or("Language server input is unavailable")?;
  let stdout = child
    .stdout
    .take()
    .ok_or("Language server output is unavailable")?;
  let is_typst = language == "typst";
  let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
  servers.insert(
    id,
    Server {
      child,
      stdin: Arc::new(Mutex::new(stdin)),
      language,
    },
  );
  thread::spawn(move || {
    let mut reader = BufReader::new(stdout);
    let reason = loop {
      match lsp_protocol::read_message(&mut reader) {
        Ok(Some(message)) => {
          let method = message_method(&message);
          if is_typst {
            if let Some(request_id) = response_id(&message) {
              if let Ok(mut requests) = TYPST_REQUEST_STARTED.lock() {
                if let Some((stage, started)) = requests.remove(&(id, request_id)) {
                  trace_typst_event(stage, started.elapsed().as_secs_f64() * 1000.0);
                }
              }
            }
            let stage = match method.as_deref() {
              Some("tinymist/compileStatus") => Some("tinymist-preview-compile-status"),
              Some("tinymist/devEvent") => Some("tinymist-preview-dev-event"),
              _ => None,
            };
            if let Some(stage) = stage {
              if let Ok(mut previews) = TYPST_PREVIEW_STARTED.lock() {
                if let Some(started) = previews.remove(&id) {
                  trace_typst_event(stage, started.elapsed().as_secs_f64() * 1000.0);
                }
              }
            }
          }
          if is_typst && method.as_deref() == Some("textDocument/publishDiagnostics") {
            if let Ok(mut updates) = TYPST_UPDATE_STARTED.lock() {
              if let Some(started) = updates.remove(&id) {
                trace_typst_event(
                  "tinymist-diagnostics",
                  started.elapsed().as_secs_f64() * 1000.0,
                );
              }
            }
          }
          if events.send(ServerEvent::Message(message)).is_err() {
            break "Editor disconnected".to_string();
          }
        }
        Ok(None) => break "Language server exited".to_string(),
        Err(error) => break format!("Language server output: {error}"),
      }
    };
    let _ = events.send(ServerEvent::Closed(reason));
  });
  Ok(id)
}

#[tauri::command]
pub async fn lsp_send(
  state: tauri::State<'_, ServerState>,
  id: u64,
  message: String,
) -> Result<(), String> {
  let (stdin, language) = {
    let servers = state
      .servers
      .lock()
      .map_err(|_| "Language server state is unavailable")?;
    let server = servers.get(&id).ok_or("Language server is not running")?;
    (Arc::clone(&server.stdin), server.language.clone())
  };
  tauri::async_runtime::spawn_blocking(move || {
    let mut stdin = stdin
      .lock()
      .map_err(|_| "Language server input is unavailable")?;
    let typst_method = if language == "typst" {
      message_method(&message)
    } else {
      None
    };
    let typst_request = match typst_method.as_deref() {
      Some("textDocument/didOpen") => Some("typst-didOpen"),
      Some("textDocument/didChange") => Some("typst-didChange"),
      _ => None,
    };
    let preview_request = if language == "typst" {
      traced_request(&message)
    } else {
      None
    };
    let request_started = typst_request.map(|_| Instant::now());
    let preview_started = preview_request.as_ref().map(|_| Instant::now());
    if typst_request.is_some() {
      if let Ok(mut updates) = TYPST_UPDATE_STARTED.lock() {
        updates.insert(id, request_started.expect("Typst request timestamp"));
      }
    }
    if let (Some((request_id, stage)), Some(started)) = (&preview_request, preview_started) {
      if let Ok(mut requests) = TYPST_REQUEST_STARTED.lock() {
        requests.insert((id, request_id.clone()), (*stage, started));
      }
      if *stage == "preview-start-response" {
        if let Ok(mut previews) = TYPST_PREVIEW_STARTED.lock() {
          previews.insert(id, started);
        }
      }
    }
    if let Err(error) = lsp_protocol::write_message(&mut *stdin, &message) {
      if typst_request.is_some() {
        if let Ok(mut updates) = TYPST_UPDATE_STARTED.lock() {
          updates.remove(&id);
        }
      }
      if let Some((request_id, _)) = preview_request {
        if let Ok(mut requests) = TYPST_REQUEST_STARTED.lock() {
          requests.remove(&(id, request_id));
        }
        if let Ok(mut previews) = TYPST_PREVIEW_STARTED.lock() {
          previews.remove(&id);
        }
      }
      return Err(format!("Could not send language server message: {error}"));
    }
    if let Some(stage) = typst_request {
      trace_typst_event(
        stage,
        request_started
          .expect("Typst change timestamp")
          .elapsed()
          .as_secs_f64()
          * 1000.0,
      );
    }
    Ok(())
  })
  .await
  .map_err(|error| format!("Language server input task failed: {error}"))?
}

#[tauri::command]
pub fn lsp_stop(state: tauri::State<'_, ServerState>, id: u64) -> Result<(), String> {
  let server = state
    .servers
    .lock()
    .map_err(|_| "Language server state is unavailable")?
    .remove(&id);
  if let Ok(mut updates) = TYPST_UPDATE_STARTED.lock() {
    updates.remove(&id);
  }
  if let Ok(mut requests) = TYPST_REQUEST_STARTED.lock() {
    requests.retain(|(server_id, _), _| *server_id != id);
  }
  if let Ok(mut previews) = TYPST_PREVIEW_STARTED.lock() {
    previews.remove(&id);
  }
  drop(server);
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  fn extracts_language_server_message_methods_for_tracing() {
    assert_eq!(
      message_method(r#"{"jsonrpc":"2.0","method":"textDocument/didChange"}"#),
      Some("textDocument/didChange".into())
    );
    assert_eq!(
      message_method(r#"{"jsonrpc":"2.0","id":1,"result":{}}"#),
      None
    );
    assert_eq!(message_method("not json"), None);
  }

  #[test]
  fn times_typst_initialization_and_preview_start_responses() {
    assert_eq!(
      traced_request(r#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#),
      Some(("1".into(), "lsp-initialize-response"))
    );
    assert_eq!(
      traced_request(
        r#"{"jsonrpc":"2.0","id":"preview-1","method":"workspace/executeCommand","params":{"command":"tinymist.doStartPreview"}}"#
      ),
      Some(("preview-1".into(), "preview-start-response"))
    );
    assert_eq!(
      response_id(r#"{"jsonrpc":"2.0","id":1,"result":{}}"#),
      Some("1".into())
    );
    assert_eq!(
      response_id(r#"{"jsonrpc":"2.0","id":1,"method":"workspace/configuration"}"#),
      None
    );
    assert_eq!(
      traced_request(
        r#"{"jsonrpc":"2.0","id":2,"method":"workspace/executeCommand","params":{"command":"tinymist.scrollPreview"}}"#
      ),
      None
    );
  }

  #[test]
  fn only_supported_servers_can_be_started() {
    assert_eq!(
      server_command("markdown").unwrap(),
      ("marksman", &["server"][..])
    );
    assert_eq!(server_command("typst").unwrap().0, "tinymist");
    assert_eq!(server_command("latex").unwrap().0, "texlab");
    assert!(server_command("../../bin/sh").is_err());
  }
  #[test]
  fn validates_configured_server_paths() {
    assert_eq!(
      server_executable("marksman", "").unwrap(),
      Path::new("marksman")
    );
    assert!(server_executable("marksman", "relative/path").is_err());
    assert!(server_executable("marksman", "/does-not-exist").is_err());
  }
}
