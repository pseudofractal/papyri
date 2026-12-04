//! Embedded browser panel for macOS and Windows using Tauri child webviews.
//!
//! Linux keeps the GTK/WebKitGTK implementation in `browser.rs`; this module
//! uses the same Tauri multi-webview API on the other desktop platforms so the
//! panel, tabs, navigation, zoom, DOM bridge, and popups behave consistently.

use crate::browser_common::{
  browser_log, clamp_zoom, insert_quote_script, is_allowed_navigation, is_allowed_url,
  normalize_site, normalize_url, site_home, wikipedia_search_url, BrowserState, BROWSER_EVENT,
  DEFAULT_URL, SITE_WIKIPEDIA,
};
use serde_json::Value;
use std::{
  collections::HashMap,
  path::PathBuf,
  sync::{mpsc, Arc, Mutex},
  time::Duration,
};
use tauri::{
  webview::{NewWindowResponse, PageLoadEvent, Webview, WebviewBuilder},
  AppHandle, Emitter, LogicalPosition, LogicalSize, Rect, WebviewUrl, Window,
};

const DOM_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(target_os = "macos")]
const DATA_STORE_ID: [u8; 16] = *b"papyri-browser01";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NavDirection {
  Back,
  Forward,
}

#[derive(Clone, Debug)]
struct SiteHistory {
  entries: Vec<String>,
  index: usize,
  pending: Option<NavDirection>,
}

impl SiteHistory {
  fn new(home: &str) -> Self {
    Self {
      entries: vec![home.to_string()],
      index: 0,
      pending: None,
    }
  }

  fn record(&mut self, url: &str) {
    if url.is_empty() {
      return;
    }
    if self.pending.take().is_some() {
      return;
    }
    if self.entries.get(self.index).map(String::as_str) == Some(url) {
      return;
    }
    self.entries.truncate(self.index + 1);
    self.entries.push(url.to_string());
    self.index = self.entries.len() - 1;
  }

  fn request_back(&mut self) -> bool {
    if self.index == 0 {
      return false;
    }
    self.index -= 1;
    self.pending = Some(NavDirection::Back);
    true
  }

  fn request_forward(&mut self) -> bool {
    if self.index + 1 >= self.entries.len() {
      return false;
    }
    self.index += 1;
    self.pending = Some(NavDirection::Forward);
    true
  }

  fn can_go_back(&self) -> bool {
    self.index > 0
  }

  fn can_go_forward(&self) -> bool {
    self.index + 1 < self.entries.len()
  }
}

struct Host {
  app: AppHandle,
  window: Window,
  data_dir: PathBuf,
  views: HashMap<String, Webview>,
  active: Arc<Mutex<Option<String>>>,
  history: Arc<Mutex<HashMap<String, SiteHistory>>>,
  zoom: Arc<Mutex<f64>>,
  bounds: (f64, f64, f64, f64),
  visible: bool,
}

static HOST: Mutex<Option<Host>> = Mutex::new(None);

fn with_host<T>(action: impl FnOnce(&mut Host) -> Result<T, String>) -> Result<T, String> {
  let mut host = HOST
    .lock()
    .map_err(|_| "The browser panel is unavailable.".to_string())?;
  action(
    host
      .as_mut()
      .ok_or_else(|| "The browser panel is unavailable.".to_string())?,
  )
}

fn emit_state(
  app: &AppHandle,
  active: &Arc<Mutex<Option<String>>>,
  history: &Arc<Mutex<HashMap<String, SiteHistory>>>,
  site: &str,
  view: &Webview,
  title: String,
  loading: bool,
  record_url: bool,
  zoom: f64,
  error: Option<String>,
) {
  let url = view.url().map(|url| url.to_string()).unwrap_or_default();
  let (can_go_back, can_go_forward) = history
    .lock()
    .map(|mut map| {
      let entry = map
        .entry(site.to_string())
        .or_insert_with(|| SiteHistory::new(site_home(site).unwrap_or(&url)));
      if record_url {
        entry.record(&url);
      }
      (entry.can_go_back(), entry.can_go_forward())
    })
    .unwrap_or((false, false));
  if active
    .lock()
    .map(|value| value.as_deref() != Some(site))
    .unwrap_or(true)
  {
    return;
  }
  let state = BrowserState {
    site: site.to_string(),
    url,
    title,
    loading,
    can_go_back,
    can_go_forward,
    zoom,
    error,
  };
  let _ = app.emit_to("main", BROWSER_EVENT, state);
}

pub fn install(
  window: &tauri::WebviewWindow,
  app: AppHandle,
  data_dir: PathBuf,
  _cache_dir: PathBuf,
) -> Result<(), String> {
  std::fs::create_dir_all(&data_dir)
    .map_err(|error| format!("Could not create browser data directory: {error}"))?;
  browser_log("installed Tauri child-webview browser panel");
  *HOST
    .lock()
    .map_err(|_| "The browser panel is unavailable.".to_string())? = Some(Host {
    app,
    window: window.as_ref().window(),
    data_dir,
    views: HashMap::new(),
    active: Arc::new(Mutex::new(None)),
    history: Arc::new(Mutex::new(HashMap::new())),
    zoom: Arc::new(Mutex::new(1.0)),
    bounds: (0.0, 0.0, 1.0, 1.0),
    visible: false,
  });
  Ok(())
}

impl Host {
  fn active_view(&self) -> Option<Webview> {
    self
      .active
      .lock()
      .ok()
      .and_then(|site| site.as_ref().and_then(|site| self.views.get(site).cloned()))
  }

  fn ensure_view(&mut self, site: &str) -> Result<(), String> {
    if self.views.contains_key(site) {
      return Ok(());
    }
    let home = site_home(site).ok_or_else(|| format!("Unknown browser site: {site}"))?;
    let url = home
      .parse()
      .map_err(|error| format!("Invalid browser address: {error}"))?;
    let label = format!("papyri-browser-{site}");
    let active = self.active.clone();
    let history = self.history.clone();
    let zoom = self.zoom.clone();
    let app = self.app.clone();
    let site_id = site.to_string();
    if let Ok(mut map) = history.lock() {
      map
        .entry(site_id.clone())
        .or_insert_with(|| SiteHistory::new(home));
    }
    let mut builder = WebviewBuilder::new(label, WebviewUrl::External(url))
      .initialization_script(include_str!("browser_dom.js"))
      .on_navigation(|url| is_allowed_navigation(url.as_str()))
      .on_new_window({
        let app = app.clone();
        move |url, features| {
          if !is_allowed_url(url.as_str()) {
            return NewWindowResponse::Deny;
          }
          let label = format!("papyri-browser-{}", crate::platform::unique_name("popup"));
          #[cfg(target_os = "windows")]
          let environment = features.opener().environment.clone();
          #[cfg(target_os = "macos")]
          let configuration = features.opener().target_configuration.clone();
          #[allow(unused_mut)]
          let mut builder =
            tauri::WebviewWindowBuilder::new(&app, label, WebviewUrl::External(url))
              .title("Papyri Browser")
              .inner_size(
                features.size().map(|size| size.width).unwrap_or(1000.0),
                features.size().map(|size| size.height).unwrap_or(800.0),
              )
              .window_features(features);
          #[cfg(target_os = "windows")]
          {
            builder = builder.with_environment(environment);
          }
          #[cfg(target_os = "macos")]
          {
            builder = builder.with_webview_configuration(configuration);
          }
          match builder.build() {
            Ok(window) => NewWindowResponse::Create { window },
            Err(_) => NewWindowResponse::Deny,
          }
        }
      })
      .on_page_load({
        let app = app.clone();
        let active = active.clone();
        let history = history.clone();
        let zoom = zoom.clone();
        let site_id = site_id.clone();
        move |view, payload| {
          let loading = payload.event() == PageLoadEvent::Started;
          let value = zoom.lock().map(|value| *value).unwrap_or(1.0);
          emit_state(
            &app,
            &active,
            &history,
            &site_id,
            &view,
            String::new(),
            loading,
            !loading,
            value,
            None,
          );
        }
      })
      .on_document_title_changed({
        let app = app.clone();
        let active = active.clone();
        let history = history.clone();
        let zoom = zoom.clone();
        let site_id = site_id.clone();
        move |view, title| {
          let value = zoom.lock().map(|value| *value).unwrap_or(1.0);
          emit_state(
            &app, &active, &history, &site_id, &view, title, false, true, value, None,
          );
        }
      });
    #[cfg(target_os = "windows")]
    {
      builder = builder.data_directory(self.data_dir.clone());
    }
    #[cfg(target_os = "macos")]
    {
      builder = builder.data_store_identifier(DATA_STORE_ID);
    }
    let (x, y, width, height) = self.bounds;
    let view = self
      .window
      .add_child(
        builder,
        LogicalPosition::new(x, y),
        LogicalSize::new(width.max(1.0), height.max(1.0)),
      )
      .map_err(|error| format!("Could not create the browser view: {error}"))?;
    view
      .set_zoom(self.zoom.lock().map(|value| *value).unwrap_or(1.0))
      .map_err(|error| error.to_string())?;
    view.hide().map_err(|error| error.to_string())?;
    self.views.insert(site.to_string(), view);
    Ok(())
  }

  fn activate(&mut self, site: &str) -> Result<(), String> {
    if !self.views.contains_key(site) {
      return Err(format!("Unknown browser site: {site}"));
    }
    *self
      .active
      .lock()
      .map_err(|_| "The browser panel is unavailable.".to_string())? = Some(site.to_string());
    for (id, view) in &self.views {
      if id == site {
        if self.visible {
          view.show().map_err(|error| error.to_string())?;
          view.set_focus().map_err(|error| error.to_string())?;
        }
      } else {
        view.hide().map_err(|error| error.to_string())?;
      }
    }
    if let Some(view) = self.views.get(site) {
      let value = self.zoom.lock().map(|value| *value).unwrap_or(1.0);
      emit_state(
        &self.app,
        &self.active,
        &self.history,
        site,
        view,
        String::new(),
        false,
        false,
        value,
        None,
      );
    }
    Ok(())
  }

  fn show(&mut self, site: &str, url: Option<&str>) -> Result<(), String> {
    self.ensure_view(site)?;
    if let Some(url) = url {
      self.navigate(site, url)?;
    }
    self.visible = true;
    self.activate(site)
  }

  fn navigate(&mut self, site: &str, url: &str) -> Result<(), String> {
    let view = self
      .views
      .get(site)
      .ok_or_else(|| format!("Unknown browser site: {site}"))?;
    let target = url
      .parse()
      .map_err(|error| format!("Invalid browser address: {error}"))?;
    view.navigate(target).map_err(|error| error.to_string())
  }

  fn set_visible(&mut self, visible: bool) -> Result<(), String> {
    self.visible = visible;
    let active = self.active.lock().ok().and_then(|site| site.clone());
    for (id, view) in &self.views {
      if visible && active.as_deref() == Some(id.as_str()) {
        view.show().map_err(|error| error.to_string())?;
      } else {
        view.hide().map_err(|error| error.to_string())?;
      }
    }
    if visible {
      if let Some(view) = self.active_view() {
        view.set_focus().map_err(|error| error.to_string())?;
      }
    }
    Ok(())
  }

  fn set_bounds(&mut self, bounds: (f64, f64, f64, f64)) -> Result<(), String> {
    self.bounds = bounds;
    let rect = Rect {
      position: LogicalPosition::new(bounds.0, bounds.1).into(),
      size: LogicalSize::new(bounds.2.max(1.0), bounds.3.max(1.0)).into(),
    };
    for view in self.views.values() {
      view.set_bounds(rect).map_err(|error| error.to_string())?;
    }
    Ok(())
  }

  fn set_zoom(&mut self, zoom: f64) -> Result<(), String> {
    let zoom = clamp_zoom(zoom);
    *self
      .zoom
      .lock()
      .map_err(|_| "The browser panel is unavailable.".to_string())? = zoom;
    if let Some(view) = self.active_view() {
      view.set_zoom(zoom).map_err(|error| error.to_string())?;
    }
    Ok(())
  }
}

#[tauri::command]
pub fn browser_show(app: AppHandle, site: String, url: Option<String>) -> Result<(), String> {
  let site = normalize_site(&site)?;
  let url = url.map(|value| normalize_url(&value)).transpose()?;
  with_host(|host| {
    let _ = &app;
    host.show(&site, url.as_deref())
  })
}

#[tauri::command]
pub fn browser_select(app: AppHandle, site: String) -> Result<(), String> {
  let site = normalize_site(&site)?;
  with_host(|host| {
    let _ = &app;
    host.activate(&site)
  })
}

#[tauri::command]
pub fn browser_navigate(app: AppHandle, url: String) -> Result<(), String> {
  let url = normalize_url(&url)?;
  with_host(|host| {
    let _ = &app;
    let site = host
      .active
      .lock()
      .ok()
      .and_then(|site| site.clone())
      .ok_or_else(|| "No website tab is active.".to_string())?;
    host.navigate(&site, &url)
  })
}

#[tauri::command]
pub fn browser_back(app: AppHandle) -> Result<(), String> {
  with_host(|host| {
    let _ = &app;
    let site = host
      .active
      .lock()
      .ok()
      .and_then(|site| site.clone())
      .ok_or_else(|| "No website tab is active.".to_string())?;
    let view = host
      .views
      .get(&site)
      .ok_or_else(|| "No website tab is active.".to_string())?;
    if let Ok(mut map) = host.history.lock() {
      if let Some(entry) = map.get_mut(&site) {
        entry.request_back();
      }
    }
    view
      .eval("history.back()")
      .map_err(|error| error.to_string())?;
    let value = host.zoom.lock().map(|value| *value).unwrap_or(1.0);
    emit_state(
      &host.app,
      &host.active,
      &host.history,
      &site,
      view,
      String::new(),
      false,
      false,
      value,
      None,
    );
    Ok(())
  })
}

#[tauri::command]
pub fn browser_forward(app: AppHandle) -> Result<(), String> {
  with_host(|host| {
    let _ = &app;
    let site = host
      .active
      .lock()
      .ok()
      .and_then(|site| site.clone())
      .ok_or_else(|| "No website tab is active.".to_string())?;
    let view = host
      .views
      .get(&site)
      .ok_or_else(|| "No website tab is active.".to_string())?;
    if let Ok(mut map) = host.history.lock() {
      if let Some(entry) = map.get_mut(&site) {
        entry.request_forward();
      }
    }
    view
      .eval("history.forward()")
      .map_err(|error| error.to_string())?;
    let value = host.zoom.lock().map(|value| *value).unwrap_or(1.0);
    emit_state(
      &host.app,
      &host.active,
      &host.history,
      &site,
      view,
      String::new(),
      false,
      false,
      value,
      None,
    );
    Ok(())
  })
}

#[tauri::command]
pub fn browser_reload(app: AppHandle) -> Result<(), String> {
  with_host(|host| {
    let _ = &app;
    let view = host
      .active_view()
      .ok_or_else(|| "No website tab is active.".to_string())?;
    view.reload().map_err(|error| error.to_string())
  })
}

#[tauri::command]
pub fn browser_stop(app: AppHandle) -> Result<(), String> {
  with_host(|host| {
    let _ = &app;
    let view = host
      .active_view()
      .ok_or_else(|| "No website tab is active.".to_string())?;
    view
      .eval("window.stop()")
      .map_err(|error| error.to_string())
  })
}

#[tauri::command]
pub fn browser_set_visible(app: AppHandle, visible: bool) -> Result<(), String> {
  with_host(|host| {
    let _ = &app;
    host.set_visible(visible)
  })
}

#[tauri::command]
pub fn browser_set_bounds(
  app: AppHandle,
  x: i32,
  y: i32,
  width: i32,
  height: i32,
) -> Result<(), String> {
  with_host(|host| {
    let _ = &app;
    host.set_bounds((
      x.max(0) as f64,
      y.max(0) as f64,
      width.max(1) as f64,
      height.max(1) as f64,
    ))
  })
}

#[tauri::command]
pub fn browser_set_zoom(app: AppHandle, zoom: f64) -> Result<(), String> {
  with_host(|host| {
    let _ = &app;
    host.set_zoom(zoom)
  })
}

#[tauri::command]
pub fn browser_quote(app: AppHandle, site: String, text: String) -> Result<(), String> {
  let site = normalize_site(&site)?;
  if text.trim().is_empty() || text.len() > 100_000 {
    return Err("The selected text is empty or too large.".into());
  }
  with_host(|host| {
    let _ = &app;
    let view = host
      .views
      .get(&site)
      .ok_or_else(|| "No website tab is active.".to_string())?;
    view
      .eval(insert_quote_script(&text, false))
      .map_err(|error| error.to_string())
  })
}

#[tauri::command]
pub fn browser_search_wikipedia(app: AppHandle, text: String) -> Result<(), String> {
  let text = text.trim();
  if text.is_empty() || text.len() > 20_000 {
    return Err("The selected text is empty or too large.".into());
  }
  let url = wikipedia_search_url(text)?;
  with_host(|host| {
    let _ = &app;
    host.show(SITE_WIKIPEDIA, Some(&url))
  })
}

#[tauri::command]
pub async fn browser_open_window(app: AppHandle, url: Option<String>) -> Result<(), String> {
  let url = normalize_url(url.as_deref().unwrap_or(DEFAULT_URL))?;
  let label = format!("papyri-browser-{}", crate::platform::unique_name("window"));
  let target = url
    .parse()
    .map_err(|error| format!("Invalid browser address: {error}"))?;
  let data_dir = with_host(|host| {
    let _ = &app;
    Ok(host.data_dir.clone())
  })?;
  #[allow(unused_mut)]
  let mut builder = tauri::WebviewWindowBuilder::new(&app, label, WebviewUrl::External(target))
    .title("Papyri Browser")
    .inner_size(1000.0, 800.0);
  #[cfg(target_os = "windows")]
  {
    builder = builder.data_directory(data_dir);
  }
  #[cfg(target_os = "macos")]
  {
    let _ = data_dir;
    builder = builder.data_store_identifier(DATA_STORE_ID);
  }
  builder.build().map_err(|error| error.to_string())?;
  Ok(())
}

#[tauri::command]
pub async fn browser_dom(app: AppHandle, action: String, params: Value) -> Result<Value, String> {
  let view = with_host(|host| {
    let _ = &app;
    let view = host
      .active_view()
      .ok_or_else(|| "No website tab is active.".to_string())?;
    Ok(view)
  })?;
  let action = serde_json::to_string(&action).map_err(|error| error.to_string())?;
  let params = serde_json::to_string(&params).map_err(|error| error.to_string())?;
  let script = format!(
    "(() => {{ try {{ return JSON.stringify(window.__papyriDom.invoke({action}, {params})); }} catch (error) {{ return JSON.stringify({{ __papyri_error: String(error) }}); }} }})()"
  );
  let (sender, receiver) = mpsc::channel();
  view
    .eval_with_callback(script, move |value| {
      let _ = sender.send(value);
    })
    .map_err(|error| error.to_string())?;
  let raw = tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(DOM_TIMEOUT))
    .await
    .map_err(|error| error.to_string())?
    .map_err(|_| "The browser DOM request timed out.".to_string())?;
  let mut value: Value = serde_json::from_str(&raw)
    .map_err(|error| format!("The page returned invalid DOM data: {error}"))?;
  if let Value::String(inner) = &value {
    value = serde_json::from_str(inner)
      .map_err(|error| format!("The page returned invalid DOM data: {error}"))?;
  }
  if let Some(error) = value.get("__papyri_error").and_then(Value::as_str) {
    return Err(error.to_string());
  }
  Ok(value)
}

#[tauri::command]
pub async fn browser_capture(
  app: AppHandle,
  rect: Option<crate::screenshot::NormalizedRect>,
  output: Option<String>,
  clipboard: bool,
) -> Result<Value, String> {
  let (window, bounds, visible) = with_host(|host| {
    let _ = &app;
    Ok((host.window.clone(), host.bounds, host.visible))
  })?;
  if !visible {
    return Err("No website tab is visible.".into());
  }
  let (x, y, width, height) = bounds;
  if width < 1.0 || height < 1.0 {
    return Err("The browser panel has no visible bounds.".into());
  }
  let (left, top, right, bottom) = match rect {
    Some(rect) => {
      if !rect.x.is_finite()
        || !rect.y.is_finite()
        || !rect.width.is_finite()
        || !rect.height.is_finite()
      {
        return Err("The element rectangle is invalid.".into());
      }
      (
        x + rect.x.clamp(0.0, 1.0) * width,
        y + rect.y.clamp(0.0, 1.0) * height,
        x + (rect.x + rect.width).clamp(0.0, 1.0) * width,
        y + (rect.y + rect.height).clamp(0.0, 1.0) * height,
      )
    }
    None => (x, y, x + width, y + height),
  };
  let region = screen_region(&window, left, top, right, bottom)?;
  let bytes = crate::screenshot::capture_region(region)?;
  crate::screenshot::store_png(bytes, output, clipboard, "browser")
}

#[cfg(target_os = "macos")]
fn screen_region(
  window: &Window,
  left: f64,
  top: f64,
  right: f64,
  bottom: f64,
) -> Result<crate::screenshot::ScreenRegion, String> {
  let position = window.inner_position().map_err(|error| error.to_string())?;
  let scale = window.scale_factor().map_err(|error| error.to_string())?;
  Ok(crate::screenshot::ScreenRegion {
    x: (position.x as f64 / scale + left).round() as i32,
    y: (position.y as f64 / scale + top).round() as i32,
    width: (right - left).max(1.0).round() as u32,
    height: (bottom - top).max(1.0).round() as u32,
  })
}

#[cfg(target_os = "windows")]
fn screen_region(
  window: &Window,
  left: f64,
  top: f64,
  right: f64,
  bottom: f64,
) -> Result<crate::screenshot::ScreenRegion, String> {
  let position = window.inner_position().map_err(|error| error.to_string())?;
  let scale = window.scale_factor().map_err(|error| error.to_string())?;
  Ok(crate::screenshot::ScreenRegion {
    x: (position.x as f64 + left * scale).round() as i32,
    y: (position.y as f64 + top * scale).round() as i32,
    width: ((right - left) * scale).max(1.0).round() as u32,
    height: ((bottom - top) * scale).max(1.0).round() as u32,
  })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn screen_region(
  _window: &Window,
  _left: f64,
  _top: f64,
  _right: f64,
  _bottom: f64,
) -> Result<crate::screenshot::ScreenRegion, String> {
  Err("Browser capture is unavailable on this platform.".into())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn tracks_per_site_back_and_forward_history() {
    let mut history = SiteHistory::new("https://chatgpt.com/");
    assert!(!history.can_go_back());
    assert!(!history.can_go_forward());

    history.record("https://chatgpt.com/c/1");
    assert!(history.can_go_back());
    assert!(!history.can_go_forward());

    assert!(history.request_back());
    assert!(!history.can_go_back());
    assert!(history.can_go_forward());
    history.record("https://chatgpt.com/");
    assert!(!history.can_go_back());
    assert!(history.can_go_forward());

    assert!(history.request_forward());
    history.record("https://chatgpt.com/c/1");
    assert!(history.can_go_back());
    assert!(!history.can_go_forward());

    assert!(history.request_back());
    history.record("https://chatgpt.com/");
    history.record("https://chatgpt.com/c/2");
    assert!(history.can_go_back());
    assert!(!history.can_go_forward());
  }
}
