//! Resolves a picked DOM element's live bounding box, CSS selector, ARIA role/name, and label via
//! read-only CDP (`DOM.resolveNode` -> `Runtime.callFunctionOn`, with `DOM.getBoxModel` fallback)
//! so the floating spotlight and comment editor match official `packages/gui-plugins/src/browser/`
//! even when the engine's `PickedElement` carries placeholder `node#N` metadata and a zero rect.

use std::fmt::Write as _;
use std::sync::Arc;

use base64::Engine as _;
use browser_pane::PickedElement;
use opencode_kit::model::NoteComment;
use serde_json::{Value, json};

use super::host::BrowserSurfaceHost;

/// Longest computed styles and HTML a note carries, whatever the page answers.
const MAX_STYLES_CHARS: usize = 500;
const MAX_HTML_CHARS: usize = 900;
/// Largest base64 picture kept; one of at most 768 px a side is far smaller.
const MAX_PICTURE_B64: usize = 2 * 1024 * 1024;

/// Read-only function evaluated on the resolved DOM node (`chromium.ts` element descriptor).
/// Typed values, path data and scripts stay out of `html`, which uses single quotes since the note
/// escapes double ones. `clip` is in page coordinates, so only the top frame has one.
const DESCRIBE_NODE_FN: &str = r#"function() {
  var el = this && this.nodeType === 1 ? this : (this && this.parentElement ? this.parentElement : null);
  if (!el) return null;
  var r = el.getBoundingClientRect();
  var tag = (el.tagName || '').toLowerCase();
  var esc = function(s) {
    return (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1');
  };
  var part = function(n) {
    var t = (n.tagName || '').toLowerCase();
    if (!t) return '';
    if (n.id) return t + '#' + esc(n.id);
    var cls = typeof n.className === 'string'
      ? n.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(function(c){ return '.' + esc(c); }).join('')
      : '';
    var s = t + cls;
    var p = n.parentElement;
    if (p) {
      var same = 0, idx = 1;
      for (var c = p.firstElementChild; c; c = c.nextElementSibling) {
        if (c === n) idx = same + 1;
        if (c.tagName === n.tagName) same++;
      }
      if (same > 1 && !cls) s += ':nth-of-type(' + idx + ')';
    }
    return s;
  };
  var chain = [];
  var cur = el;
  while (cur && cur.nodeType === 1 && chain.length < 4) {
    var seg = part(cur);
    if (seg) chain.unshift(seg);
    if (cur.id) break;
    cur = cur.parentElement;
  }
  var selector = chain.join(' > ') || tag;
  var role = el.getAttribute('role') || (tag === 'button' ? 'button' : tag === 'a' ? 'link' : tag === 'input' ? (el.type || 'textbox') : '');
  var aria = el.getAttribute('aria-label') || '';
  var txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  var name = aria || (tag === 'img' ? (el.getAttribute('alt') || '') : '') || (tag === 'button' || tag === 'a' ? txt : '');
  var label = name ? (tag + ' "' + name.slice(0, 40) + '"') : selector;
  var html = String(el.outerHTML || '').slice(0, 20000)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/(.<svg\b[^>]*>)[\s\S]*?<\/svg>/gi, '$1…</svg>')
    .replace(/\s(value|d|srcdoc|srcset)="[^"]*"/gi, '')
    .replace(/="data:[^"]*"/gi, '="data:…"')
    .replace(/"/g, "'").replace(/\s+/g, ' ').trim();
  if (html.length > 800) html = html.slice(0, 800).replace(/[\ud800-\udbff]$/, '') + '…';
  var css = getComputedStyle(el);
  var styles = ['display', 'position', 'color', 'background-color', 'font-size', 'font-weight', 'line-height', 'margin',
    'padding', 'border', 'border-radius', 'gap', 'overflow', 'z-index', 'opacity'].map(function(k) {
    var v = css.getPropertyValue(k);
    return !v || /^(none|normal|auto|static|visible|0px|1|400|rgba\(0, 0, 0, 0\)|0px none .*)$/.test(v) ? '' : k + ': ' + v;
  }).filter(Boolean).join('; ');
  var clip = null;
  if (window === window.top) {
    var x = Math.max(0, r.left - 24), y = Math.max(0, r.top - 24);
    var w = Math.min(innerWidth, r.right + 24) - x, h = Math.min(innerHeight, r.bottom + 24) - y;
    if (w > 0 && h > 0) {
      var scale = Math.min(1, 768 / (Math.max(w, h) * (devicePixelRatio || 1)));
      clip = { x: x + scrollX, y: y + scrollY, width: w, height: h, scale: scale };
    }
  }
  return {
    html: html,
    styles: styles,
    clip: clip,
    viewport: [innerWidth, innerHeight],
    rect: [r.left || 0, r.top || 0, r.width || 0, r.height || 0],
    selector: selector,
    label: label,
    role: role || null,
    name: name || null,
    text: txt || null
  };
}"#;

/// What the page answered about a picked element beyond its place and selector.
#[derive(Default)]
pub struct Seen {
    /// Its place, computed styles and HTML, worded for the note.
    pub details: String,
    /// A small JPEG of it and what surrounds it.
    pub picture: Option<Arc<[u8]>>,
}

/// Where a pick's description stands. Every step but the first waits for one CDP answer.
#[derive(Default)]
pub enum Describe {
    #[default]
    Idle,
    Resolving { tab_id: u64, req: u64 },
    Reading { tab_id: u64, req: u64, object: String },
    Measuring { tab_id: u64, req: u64 },
    Capturing { tab_id: u64, req: u64 },
}

impl Describe {
    #[inline]
    pub fn is_idle(&self) -> bool {
        matches!(self, Self::Idle)
    }

    pub fn clear(&mut self) {
        *self = Self::Idle;
    }

    fn request(&self) -> Option<u64> {
        match self {
            Self::Idle => None,
            Self::Resolving { req, .. }
            | Self::Reading { req, .. }
            | Self::Measuring { req, .. }
            | Self::Capturing { req, .. } => Some(*req),
        }
    }

    pub fn start(app: &mut dyn BrowserSurfaceHost, tab_id: u64, backend_node_id: i64) {
        let b = app.browser_mut();
        let params = json!({ "backendNodeId": backend_node_id });
        b.overlay.describe = match b.host.send_typed_cdp(tab_id, "DOM.resolveNode", params, None) {
            Ok(req) => Self::Resolving { tab_id, req },
            Err(_) => measure(b, tab_id),
        };
    }

    pub fn poll(app: &mut dyn BrowserSurfaceHost) -> bool {
        // Avoid bumping `Tracked<BrowserPane>` when idle or while no CDP response is unblocked.
        let b_u = app.browser_untracked();
        let Some(req) = b_u.overlay.describe.request().filter(|_| b_u.host.has_ready_cdp_responses())
        else {
            return false;
        };
        let b = app.browser_mut();
        let Some(resp) = b.host.take_cdp_response(req) else {
            return false;
        };
        let val = resp.unwrap_or_default();
        match std::mem::take(&mut b.overlay.describe) {
            Self::Idle => false,
            Self::Resolving { tab_id, .. } => {
                b.overlay.describe = read(b, tab_id, &val).unwrap_or_else(|| measure(b, tab_id));
                false
            }
            Self::Reading { tab_id, object, .. } => {
                let _ = b.host.send_typed_cdp(
                    tab_id,
                    "Runtime.releaseObject",
                    json!({ "objectId": object }),
                    None,
                );
                let obj = val.pointer("/result/value").and_then(Value::as_object);
                let placed = obj.is_some_and(|obj| b.overlay.apply_described(tab_id, obj));
                b.overlay.describe = if placed { capture(b, tab_id, obj) } else { measure(b, tab_id) };
                obj.is_some()
            }
            Self::Measuring { tab_id, .. } => {
                parse_box_model(&val).is_some_and(|rect| b.overlay.apply_rect(tab_id, rect))
            }
            Self::Capturing { tab_id, .. } => {
                if let Some(data) = val.get("data").and_then(Value::as_str)
                    && data.len() <= MAX_PICTURE_B64
                    && let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data)
                {
                    b.overlay.apply_picture(tab_id, bytes.into());
                }
                false
            }
        }
    }
}

fn read(b: &mut super::BrowserPane, tab_id: u64, resolved: &Value) -> Option<Describe> {
    let object = resolved.pointer("/object/objectId").and_then(Value::as_str)?.to_owned();
    let params = json!({
        "objectId": object,
        "functionDeclaration": DESCRIBE_NODE_FN,
        "returnByValue": true,
    });
    let req = b.host.send_typed_cdp(tab_id, "Runtime.callFunctionOn", params, None).ok()?;
    Some(Describe::Reading { tab_id, req, object })
}

fn measure(b: &mut super::BrowserPane, tab_id: u64) -> Describe {
    b.overlay
        .unplaced_backend_id(tab_id)
        .and_then(|id| {
            b.host
                .send_typed_cdp(tab_id, "DOM.getBoxModel", json!({ "backendNodeId": id }), None)
                .ok()
        })
        .map_or(Describe::Idle, |req| Describe::Measuring { tab_id, req })
}

fn capture(b: &mut super::BrowserPane, tab_id: u64, obj: Option<&serde_json::Map<String, Value>>) -> Describe {
    let Some(clip) = obj.and_then(|o| o.get("clip")).filter(|clip| clip.is_object()) else {
        return Describe::Idle;
    };
    b.host
        .send_typed_cdp(
            tab_id,
            "Page.captureScreenshot",
            json!({ "format": "jpeg", "quality": 80, "clip": clip }),
            None,
        )
        .map_or(Describe::Idle, |req| Describe::Capturing { tab_id, req })
}

/// Whether the engine's pick still carries its placeholder selector or an empty rect.
pub fn is_placeholder(el: &PickedElement) -> bool {
    el.rect[2] <= 0.0 || el.rect[3] <= 0.0 || el.selector.starts_with("node#")
}

/// The part of a note that says what the element looks like. Page text stays quoted, as in the
/// rest of the subject.
pub fn element_details(rect: [f32; 4], obj: &serde_json::Map<String, Value>) -> String {
    let mut out = String::new();
    let view = |i: usize| obj.get("viewport").and_then(|v| v.get(i)).and_then(Value::as_f64);
    if let (Some(w), Some(h)) = (view(0), view(1)) {
        let [x, y, rw, rh] = rect;
        write!(out, "{rw:.0}x{rh:.0} px at x {x:.0}, y {y:.0} in a {w:.0}x{h:.0} viewport").ok();
    }
    for (key, label, max) in
        [("styles", "computed styles", MAX_STYLES_CHARS), ("html", "HTML", MAX_HTML_CHARS)]
    {
        let Some(s) = obj.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let s = s.char_indices().nth(max).map_or(s, |(end, _)| &s[..end]);
        if !out.is_empty() {
            out.push_str("; ");
        }
        write!(out, "{label} {}", JsonStr(s)).ok();
    }
    out
}

pub fn apply_object(el: &mut PickedElement, obj: &serde_json::Map<String, Value>) -> bool {
    if let Some(s) = obj.get("selector").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        s.clone_into(&mut el.selector);
    }
    if let Some(s) = obj.get("label").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        s.clone_into(&mut el.label);
    }
    if let Some(s) = obj.get("role").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        el.role = Some(s.to_owned());
    }
    if let Some(s) = obj.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        el.name = Some(s.to_owned());
    }
    if let Some(s) = obj.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        el.text = Some(s.to_owned());
    }
    if let Some(arr) = obj.get("rect").and_then(Value::as_array)
        && arr.len() == 4
    {
        let r = [
            arr[0].as_f64().unwrap_or(0.0) as f32,
            arr[1].as_f64().unwrap_or(0.0) as f32,
            arr[2].as_f64().unwrap_or(0.0) as f32,
            arr[3].as_f64().unwrap_or(0.0) as f32,
        ];
        if r[2] > 0.0 && r[3] > 0.0 {
            el.rect = r;
            return true;
        }
    }
    false
}

fn parse_box_model(val: &Value) -> Option<[f32; 4]> {
    let quad = val.pointer("/model/border").and_then(Value::as_array)?;
    if quad.len() < 8 {
        return None;
    }
    let xs = [0, 2, 4, 6].map(|i| quad[i].as_f64().unwrap_or(0.0) as f32);
    let ys = [1, 3, 5, 7].map(|i| quad[i].as_f64().unwrap_or(0.0) as f32);
    let min_x = xs.into_iter().fold(f32::INFINITY, f32::min);
    let max_x = xs.into_iter().fold(f32::NEG_INFINITY, f32::max);
    let min_y = ys.into_iter().fold(f32::INFINITY, f32::min);
    let max_y = ys.into_iter().fold(f32::NEG_INFINITY, f32::max);
    let w = (max_x - min_x).max(0.0);
    let h = (max_y - min_y).max(0.0);
    (w > 0.0 && h > 0.0).then_some([min_x, min_y, w, h])
}

pub fn element_note(
    tab_id: u64,
    url: &str,
    element: &PickedElement,
    details: &str,
    live: bool,
    comment: &str,
) -> NoteComment {
    let label = if element.label.is_empty() {
        element.selector.clone()
    } else {
        element.label.clone()
    };
    let title = if element.selector.is_empty() {
        label.clone()
    } else {
        element.selector.clone()
    };
    let durable = format_element_subject(tab_id, url, element, details, None);
    let live_subject = (live && !element.eref.is_empty())
        .then(|| format_element_subject(tab_id, url, element, details, Some(&element.eref)));
    let live_href = (live && !element.eref.is_empty()).then(|| format!("{tab_id}#{}", element.eref));
    NoteComment {
        origin: "browser".into(),
        label,
        title: Some(title),
        subtitle: Some(opencode_i18n::t!("plugin.browser.comment.annotation").to_owned()),
        icon: Some("select-element".into()),
        subject: durable,
        comment: comment.to_owned(),
        href: Some(tab_id.to_string()),
        live_subject,
        live_href,
    }
}

struct FmtWriter<'a, 'b>(&'a mut std::fmt::Formatter<'b>);

impl std::io::Write for FmtWriter<'_, '_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let s = std::str::from_utf8(buf)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        self.0.write_str(s).map_err(std::io::Error::other)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct JsonStr<'a>(&'a str);

impl std::fmt::Display for JsonStr<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        serde_json::to_writer(FmtWriter(f), self.0).map_err(|_| std::fmt::Error)
    }
}

pub fn page_note(tab_id: u64, url: &str, title: &str, comment: &str) -> NoteComment {
    let host = url
        .split("://")
        .nth(1)
        .and_then(|rest| rest.split(['/', '?', '#']).next())
        .unwrap_or("");
    let label = if !title.is_empty() {
        title.to_owned()
    } else if !host.is_empty() {
        host.to_owned()
    } else {
        url.to_owned()
    };
    let mut subject = String::with_capacity(
        "the page in browser tab  at ".len()
            + 20
            + url.len()
            + if title.is_empty() { 0 } else { " titled \"\"".len() + title.len() },
    );
    write!(subject, "the page in browser tab {tab_id} at {url}").ok();
    if !title.is_empty() {
        write!(subject, " titled {}", JsonStr(title)).ok();
    }
    NoteComment {
        origin: "browser".into(),
        label,
        title: None,
        subtitle: None,
        icon: Some("globe".into()),
        subject,
        comment: comment.to_owned(),
        href: Some(tab_id.to_string()),
        live_subject: None,
        live_href: None,
    }
}

fn format_element_subject(
    tab_id: u64,
    url: &str,
    el: &PickedElement,
    details: &str,
    eref: Option<&str>,
) -> String {
    let mut out =
        String::with_capacity(64 + el.label.len() + url.len() + el.selector.len() + details.len());
    write!(out, "the {} element in browser tab {tab_id} at {url}", JsonStr(&el.label)).ok();
    let mut has_detail = false;
    let mut push_sep = |out: &mut String| {
        if has_detail {
            out.push_str("; ");
        } else {
            out.push_str(" (");
            has_detail = true;
        }
    };
    if let Some(role) = el.role.as_deref().filter(|s| !s.is_empty()) {
        push_sep(&mut out);
        out.push_str("role ");
        out.push_str(role);
    }
    if let Some(name) = el.name.as_deref().filter(|s| !s.is_empty()) {
        push_sep(&mut out);
        write!(out, "accessible name {}", JsonStr(name)).ok();
    }
    if let Some(txt) = el.text.as_deref().filter(|s| !s.is_empty() && Some(*s) != el.name.as_deref()) {
        let short = match txt.char_indices().nth(80) {
            Some((idx, _)) => &txt[..idx],
            None => txt,
        };
        push_sep(&mut out);
        write!(out, "text {}", JsonStr(short)).ok();
    }
    if !el.selector.is_empty() {
        push_sep(&mut out);
        write!(out, "selector {}", JsonStr(&el.selector)).ok();
        if el.selector.contains(" >>> ") {
            out.push_str(" (\">>>\" enters a shadow root)");
        }
    }
    if !details.is_empty() {
        push_sep(&mut out);
        out.push_str(details);
    }
    if let Some(r) = eref {
        let trimmed = r.strip_prefix('@').unwrap_or(r);
        push_sep(&mut out);
        out.push_str("browser ref @");
        out.push_str(trimmed);
        out.push_str(
            ", usable as ref in any browser tool including browser.evaluate until the page navigates",
        );
    }
    if has_detail {
        out.push(')');
    }
    out
}
