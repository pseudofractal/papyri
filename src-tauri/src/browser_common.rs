//! Shared constants, URL validation, state payloads, and composer scripts for
//! the desktop embedded browser panel implementations.

use serde::Serialize;

pub const BROWSER_EVENT: &str = "papyri://browser";
pub const DEFAULT_URL: &str = "https://chatgpt.com/";

pub const SITE_CHATGPT: &str = "chatgpt";
pub const SITE_WIKIPEDIA: &str = "wikipedia";
pub const SITE_GEMINI: &str = "gemini";

pub const MIN_ZOOM: f64 = 0.25;
pub const MAX_ZOOM: f64 = 5.0;

pub fn site_home(site: &str) -> Option<&'static str> {
  match site {
    SITE_CHATGPT => Some("https://chatgpt.com/"),
    SITE_WIKIPEDIA => Some("https://en.wikipedia.org/wiki/Main_Page"),
    SITE_GEMINI => Some("https://gemini.google.com/"),
    _ => None,
  }
}

pub fn normalize_site(site: &str) -> Result<String, String> {
  let site = site.trim();
  if site_home(site).is_some() {
    Ok(site.to_string())
  } else {
    Err(format!("Unknown browser site: {site}"))
  }
}

pub fn clamp_zoom(zoom: f64) -> f64 {
  if zoom.is_finite() {
    zoom.clamp(MIN_ZOOM, MAX_ZOOM)
  } else {
    1.0
  }
}

pub fn is_allowed_url(url: &str) -> bool {
  let trimmed = url.trim();
  let scheme = trimmed.to_ascii_lowercase();
  !trimmed.is_empty()
    && ["https://", "http://", "about:blank"]
      .iter()
      .any(|prefix| scheme.starts_with(prefix))
}

/// Page-initiated routes may also use in-memory schemes. Local files and
/// application schemes stay blocked.
pub fn is_allowed_navigation(url: &str) -> bool {
  is_allowed_url(url) || url.starts_with("blob:") || url.starts_with("data:")
}

pub fn normalize_url(url: &str) -> Result<String, String> {
  let trimmed = url.trim();
  if !is_allowed_url(trimmed) {
    return Err("Only HTTP and HTTPS addresses are supported in the browser panel.".into());
  }
  Ok(trimmed.to_string())
}

pub fn wikipedia_search_url(text: &str) -> Result<String, String> {
  let mut target =
    url::Url::parse("https://en.wikipedia.org/w/index.php").map_err(|error| error.to_string())?;
  target.query_pairs_mut().append_pair("search", text);
  Ok(target.to_string())
}

pub fn browser_log(message: impl AsRef<str>) {
  if cfg!(debug_assertions) {
    eprintln!("[browser] {}", message.as_ref());
  }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserState {
  pub site: String,
  pub url: String,
  pub title: String,
  pub loading: bool,
  pub can_go_back: bool,
  pub can_go_forward: bool,
  pub zoom: f64,
  pub error: Option<String>,
}

pub fn insert_quote_script(text: &str, log_insertion: bool) -> String {
  let quoted = text
    .lines()
    .map(|line| format!("> {line}"))
    .collect::<Vec<_>>()
    .join("\n");
  let prompt = format!("{quoted}\n\n");
  let text_json = serde_json::to_string(&prompt).unwrap_or_else(|_| "\"\"".to_string());
  let log_line = if log_insertion {
    "console.info('Papyri: inserted quote into composer');"
  } else {
    ""
  };
  format!(
    r#"
(function () {{
  const text = {text_json};
  let attempts = 0;
  function apply() {{
    const candidates = [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')]
      .filter((element) => {{
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 20 && rect.height > 10 && style.visibility !== 'hidden' && style.display !== 'none';
      }});
    const target = candidates[candidates.length - 1];
    if (!target) {{
      if (attempts++ < 12) setTimeout(apply, 250);
      return;
    }}
    target.focus();
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {{
      const prototype = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      const next = (target.value ? target.value + '\n\n' : '') + text;
      if (setter) setter.call(target, next);
      else target.value = next;
      if (target instanceof HTMLTextAreaElement) target.setSelectionRange(next.length, next.length);
      target.dispatchEvent(new InputEvent('input', {{ bubbles: true, inputType: 'insertText', data: text }}));
    }} else {{
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      const before = target.innerText;
      document.execCommand('insertText', false, text);
      if (target.innerText === before) {{
        target.innerText = before + text;
        const end = document.createRange();
        end.selectNodeContents(target);
        end.collapse(false);
        selection.removeAllRanges();
        selection.addRange(end);
      }}
      target.dispatchEvent(new InputEvent('input', {{ bubbles: true, inputType: 'insertText', data: text }}));
    }}
    target.scrollIntoView({{ block: 'nearest' }});
    {log_line}
    return 'inserted';
  }}
  return apply();
}})();
"#
  )
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn accepts_only_web_browser_addresses() {
    assert!(normalize_url("https://chatgpt.com/").is_ok());
    assert!(normalize_url("HTTPS://chatgpt.com/").is_ok());
    assert!(normalize_url("http://localhost:3000").is_ok());
    assert!(normalize_url("file:///etc/passwd").is_err());
    assert!(normalize_url("javascript:alert(1)").is_err());
    assert!(normalize_url("").is_err());
  }

  #[test]
  fn validates_site_names_zoom_and_wikipedia_search() {
    assert_eq!(normalize_site("wikipedia").unwrap(), "wikipedia");
    assert!(normalize_site("other").is_err());
    assert_eq!(clamp_zoom(0.01), MIN_ZOOM);
    assert_eq!(clamp_zoom(f64::NAN), 1.0);
    assert_eq!(
      wikipedia_search_url("quantum & optics").unwrap(),
      "https://en.wikipedia.org/w/index.php?search=quantum+%26+optics"
    );
  }
}
