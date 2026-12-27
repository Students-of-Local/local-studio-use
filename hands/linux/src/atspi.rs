//! AT-SPI over D-Bus: the accessibility tree of every toolkit that speaks it (GTK, Qt, Electron with accessibility on,
//! LibreOffice, Firefox). Reads and actions are D-Bus calls into the app's own process, so nothing here moves the
//! pointer, posts a key or raises a window.
//!
//! Calls go out concurrently on one connection: a tree read costs a few round trips per level, not per element.

use futures_util::future::join_all;
use std::cell::RefCell;
use std::collections::HashMap;
use std::time::Duration;
use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};
use zbus::Connection;

pub const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
pub const CACHE: &str = "org.a11y.atspi.Cache";
pub const ACTION: &str = "org.a11y.atspi.Action";
pub const COMPONENT: &str = "org.a11y.atspi.Component";
pub const TEXT: &str = "org.a11y.atspi.Text";
pub const EDITABLE: &str = "org.a11y.atspi.EditableText";
pub const VALUE: &str = "org.a11y.atspi.Value";
pub const SELECTION: &str = "org.a11y.atspi.Selection";
pub const TABLE: &str = "org.a11y.atspi.Table";
pub const TABLE_CELL: &str = "org.a11y.atspi.TableCell";
const NULL_PATH: &str = "/org/a11y/atspi/null";
/// Max concurrent per-node D-Bus fetches in fallback tree walks so large windows don't starve single-threaded toolkits.
const WALK_CONCURRENCY: usize = 64;

/// AtspiStateType bits.
pub mod state {
    pub const ACTIVE: u32 = 1;
    pub const CHECKED: u32 = 4;
    pub const EDITABLE: u32 = 7;
    pub const ENABLED: u32 = 8;
    pub const EXPANDABLE: u32 = 9;
    pub const EXPANDED: u32 = 10;
    pub const FOCUSED: u32 = 12;
    pub const PRESSED: u32 = 20;
    pub const SELECTED: u32 = 23;
    pub const SENSITIVE: u32 = 24;
    pub const SHOWING: u32 = 25;
    pub const VISIBLE: u32 = 30;
    pub const MANAGES_DESCENDANTS: u32 = 31;
    pub const INDETERMINATE: u32 = 32;
    pub const READ_ONLY: u32 = 43;

    /// Whether a box, a switch or a toggle button is on. GTK 4 says a toggle button that is down is pressed, not checked.
    pub fn on(role: &str, states: u64) -> bool {
        states & (1 << CHECKED) != 0 || (role == "toggle button" && states & (1 << PRESSED) != 0)
    }
}

/// AtspiCoordType.
pub const COORD_WINDOW: u32 = 1;

/// One accessible object: the app's bus name and the object's path.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Obj {
    pub bus: String,
    pub path: String,
}

#[derive(Clone, Debug, Default)]
pub struct Info {
    pub nonstandard_role: bool,
    pub role: String,
    pub name: String,
    pub description: String,
    pub states: u64,
    pub ifaces: Vec<String>,
    pub children: Vec<Obj>,
    /// Text of an editable or text element, or a Value's number.
    pub value: Option<String>,
    /// Table dimensions `(rows, cols)` when the object exposes `org.a11y.atspi.Table`.
    pub table_size: Option<(i32, i32)>,
    /// Zero-based `(row, col)` coordinates when the object exposes `org.a11y.atspi.TableCell`.
    pub cell_pos: Option<(i32, i32)>,
}

impl Info {
    pub fn has(&self, s: u32) -> bool {
        self.states & (1u64 << s) != 0
    }
    pub fn iface(&self, i: &str) -> bool {
        self.ifaces.iter().any(|x| x == i)
    }
}

pub struct Atspi {
    conn: Connection,
    /// The accessibility bus's address, handed to apps an agent starts on a bus of their own.
    pub address: String,
    /// Cached `Application.ToolkitName` per D-Bus bus name so `insert_text` avoids a round trip per keystroke.
    toolkits: RefCell<HashMap<String, String>>,
}

fn runtime_dir() -> String {
    std::env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| format!("/run/user/{}", unsafe { libc::getuid() }))
}

/// The session bus: $DBUS_SESSION_BUS_ADDRESS, else the user's bus socket in the runtime folder.
pub fn session_address() -> String {
    std::env::var("DBUS_SESSION_BUS_ADDRESS")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| format!("unix:path={}/bus", runtime_dir()))
}

impl Atspi {
    /// Connects to the accessibility bus that the session bus's org.a11y.Bus names.
    pub async fn connect() -> Result<Atspi, String> {
        let session = zbus::connection::Builder::address(session_address().as_str())
            .map_err(|e| format!("session bus address: {e}"))?
            .method_timeout(Duration::from_secs(3))
            .build()
            .await
            .map_err(|e| format!("no session bus ({e})"))?;
        let reply = session
            .call_method(
                Some("org.a11y.Bus"),
                "/org/a11y/bus",
                Some("org.a11y.Bus"),
                "GetAddress",
                &(),
            )
            .await
            .map_err(|e| format!("no accessibility bus: org.a11y.Bus didn't answer ({e})"))?;
        let address: String = reply.body().deserialize().map_err(|e| e.to_string())?;
        let conn = zbus::connection::Builder::address(address.as_str())
            .map_err(|e| format!("accessibility bus address: {e}"))?
            .method_timeout(Duration::from_secs(4))
            .build()
            .await
            .map_err(|e| format!("can't reach the accessibility bus ({e})"))?;
        Ok(Atspi {
            conn,
            address,
            toolkits: RefCell::new(HashMap::new()),
        })
    }

    async fn call<B, R>(&self, o: &Obj, iface: &str, method: &str, body: &B) -> Result<R, String>
    where
        B: serde::ser::Serialize + zbus::zvariant::DynamicType,
        R: for<'d> serde::de::Deserialize<'d> + zbus::zvariant::Type,
    {
        self.bus_call(o, iface, method, body)
            .await
            .map_err(|e| e.to_string())
    }

    async fn bus_call<B, R>(&self, o: &Obj, iface: &str, method: &str, body: &B) -> zbus::Result<R>
    where
        B: serde::ser::Serialize + zbus::zvariant::DynamicType,
        R: for<'d> serde::de::Deserialize<'d> + zbus::zvariant::Type,
    {
        let reply = self
            .conn
            .call_method(
                Some(o.bus.as_str()),
                o.path.as_str(),
                Some(iface),
                method,
                body,
            )
            .await?;
        reply.body().deserialize::<R>()
    }

    async fn prop(&self, o: &Obj, iface: &str, name: &str) -> Result<OwnedValue, String> {
        self.call(o, "org.freedesktop.DBus.Properties", "Get", &(iface, name))
            .await
    }

    async fn props_all(&self, o: &Obj, iface: &str) -> Result<HashMap<String, OwnedValue>, String> {
        self.call(o, "org.freedesktop.DBus.Properties", "GetAll", &(iface,))
            .await
    }

    pub async fn set_prop(
        &self,
        o: &Obj,
        iface: &str,
        name: &str,
        v: Value<'_>,
    ) -> Result<(), String> {
        let reply = self
            .conn
            .call_method(
                Some(o.bus.as_str()),
                o.path.as_str(),
                Some("org.freedesktop.DBus.Properties"),
                "Set",
                &(iface, name, v),
            )
            .await
            .map_err(|e| e.to_string())?;
        let _ = reply;
        Ok(())
    }

    fn objs(list: Vec<(String, OwnedObjectPath)>) -> Vec<Obj> {
        list.into_iter()
            .filter(|(_, p)| p.as_str() != NULL_PATH)
            .map(|(bus, path)| Obj {
                bus,
                path: path.as_str().to_string(),
            })
            .collect()
    }

    /// The apps registered on the bus.
    pub async fn apps(&self) -> Vec<Obj> {
        let root = Obj {
            bus: "org.a11y.atspi.Registry".into(),
            path: "/org/a11y/atspi/accessible/root".into(),
        };
        self.children(&root).await
    }

    pub async fn children(&self, o: &Obj) -> Vec<Obj> {
        self.call::<_, Vec<(String, OwnedObjectPath)>>(o, ACCESSIBLE, "GetChildren", &())
            .await
            .map(Self::objs)
            .unwrap_or_default()
    }

    pub async fn pid(&self, bus: &str) -> Option<u32> {
        let reply = self
            .conn
            .call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                "GetConnectionUnixProcessID",
                &(bus,),
            )
            .await
            .ok()?;
        reply.body().deserialize::<u32>().ok()
    }

    pub async fn role(&self, o: &Obj) -> Result<String, String> {
        Ok(self.role_info(o).await?.name)
    }

    async fn role_info(&self, o: &Obj) -> Result<Role, String> {
        // GTK 4 calls an editable entry "text box". The cache carries its numeric
        // role instead. Use that identity on both paths, including fresh ref checks.
        let id = self.bus_call::<_, u32>(o, ACCESSIBLE, "GetRole", &()).await;
        live_role(
            id,
            self.call::<_, String>(o, ACCESSIBLE, "GetRoleName", &()),
        )
        .await
    }

    pub async fn name(&self, o: &Obj) -> String {
        self.prop(o, ACCESSIBLE, "Name")
            .await
            .ok()
            .and_then(|v| String::try_from(v).ok())
            .unwrap_or_default()
    }

    pub async fn states(&self, o: &Obj) -> u64 {
        match self
            .call::<_, Vec<u32>>(o, ACCESSIBLE, "GetState", &())
            .await
        {
            Ok(v) => {
                v.first().copied().unwrap_or(0) as u64
                    | ((v.get(1).copied().unwrap_or(0) as u64) << 32)
            }
            Err(_) => 0,
        }
    }

    pub async fn ifaces(&self, o: &Obj) -> Vec<String> {
        self.call::<_, Vec<String>>(o, ACCESSIBLE, "GetInterfaces", &())
            .await
            .unwrap_or_default()
    }

    pub async fn parent(&self, o: &Obj) -> Option<Obj> {
        let v = self.prop(o, ACCESSIBLE, "Parent").await.ok()?;
        let (bus, path): (String, OwnedObjectPath) = v.try_into().ok()?;
        (path.as_str() != NULL_PATH && !path.as_str().ends_with("/root")).then(|| Obj {
            bus,
            path: path.as_str().to_string(),
        })
    }

    /// Everything a row needs, in at most two concurrent rounds. Uses `Properties.GetAll` to fetch
    /// `Name`, `Description`, and `ChildCount` together and skips `GetChildren` on leaf or hidden nodes.
    pub async fn info(&self, o: &Obj, children: bool) -> Result<Info, String> {
        self.info_inner(o, children, false).await
    }

    async fn info_inner(&self, o: &Obj, children: bool, is_root: bool) -> Result<Info, String> {
        let role_f = self.role_info(o);
        let all_f = self.props_all(o, ACCESSIBLE);
        let states_f = self.states(o);
        let ifaces_f = self.ifaces(o);
        let (role, all_props, states, ifaces) =
            futures_util::join!(role_f, all_f, states_f, ifaces_f);
        let role = role?;
        let (name, description, child_count) = match all_props {
            Ok(mut m) => {
                let name = m
                    .remove("Name")
                    .and_then(|v| String::try_from(v).ok())
                    .unwrap_or_default();
                let desc = m
                    .remove("Description")
                    .and_then(|v| String::try_from(v).ok())
                    .unwrap_or_default();
                let cc = m
                    .remove("ChildCount")
                    .and_then(|v| i32::try_from(v).ok())
                    .unwrap_or(-1);
                (name, desc, cc)
            }
            Err(_) => {
                let (name, desc) = futures_util::join!(self.name(o), async {
                    self.prop(o, ACCESSIBLE, "Description")
                        .await
                        .ok()
                        .and_then(|v| String::try_from(v).ok())
                        .unwrap_or_default()
                });
                (name, desc, -1)
            }
        };
        let mut info = Info {
            role: role.name,
            nonstandard_role: role.nonstandard,
            name,
            description,
            states,
            ifaces,
            children: vec![],
            value: None,
            table_size: None,
            cell_pos: None,
        };
        // Skip GetChildren on leaf nodes (ChildCount == 0) and hidden subtrees.
        let want_kids = children
            && child_count != 0
            && (is_root || info.has(state::SHOWING) || info.role == "menu bar");
        let want_table = info.iface(TABLE);
        let want_cell = info.iface(TABLE_CELL);
        let kids_f = async {
            if want_kids {
                self.children(o).await
            } else {
                vec![]
            }
        };
        let val_f = self.value_of(o, &info);
        let table_f = async {
            if want_table {
                self.table_size(o).await
            } else {
                None
            }
        };
        let cell_f = async {
            if want_cell {
                self.cell_position(o).await
            } else {
                None
            }
        };
        let (kids, value, table_size, cell_pos) =
            futures_util::join!(kids_f, val_f, table_f, cell_f);
        info.children = kids;
        info.value = value;
        info.table_size = table_size;
        info.cell_pos = cell_pos;
        Ok(info)
    }

    /// Lightweight post-click probe: role, states, and name with D-Bus errors propagated so teardown never looks like
    /// a zeroed state change.
    pub async fn click_probe(&self, o: &Obj) -> Result<(String, u64, String), String> {
        let role_f = self.role(o);
        let states_f = self.call::<_, Vec<u32>>(o, ACCESSIBLE, "GetState", &());
        let name_f = self.prop(o, ACCESSIBLE, "Name");
        let (role, raw_states, raw_name) = futures_util::join!(role_f, states_f, name_f);
        let role = role?;
        let v = raw_states?;
        let states = v.first().copied().unwrap_or(0) as u64
            | ((v.get(1).copied().unwrap_or(0) as u64) << 32);
        let name = String::try_from(raw_name?).unwrap_or_default();
        Ok((role, states, name))
    }

    pub async fn table_size(&self, o: &Obj) -> Option<(i32, i32)> {
        let (r, c) = futures_util::join!(
            self.prop(o, TABLE, "NRows"),
            self.prop(o, TABLE, "NColumns")
        );
        let rows = r.ok().and_then(|v| i32::try_from(v).ok())?;
        let cols = c.ok().and_then(|v| i32::try_from(v).ok())?;
        (rows >= 0 && cols >= 0).then_some((rows, cols))
    }

    pub async fn cell_position(&self, o: &Obj) -> Option<(i32, i32)> {
        let v = self.prop(o, TABLE_CELL, "Position").await.ok()?;
        let (row, col): (i32, i32) = v.try_into().ok()?;
        (row >= 0 && col >= 0).then_some((row, col))
    }

    /// The text an editable or text element holds, or a Value's number; None for anything else.
    pub async fn value_of(&self, o: &Obj, info: &Info) -> Option<String> {
        guarded_value(info, self.read_value(o, info)).await
    }

    async fn read_value(&self, o: &Obj, info: &Info) -> Option<String> {
        if info.role == "combo box" && !info.iface(EDITABLE) && info.iface(SELECTION) {
            let item = self.selected_child(o).await?;
            return Some(self.name(&item).await);
        }
        if info.iface(VALUE) && !info.iface(TEXT) {
            let v = self.current_value(o).await?;
            return Some(format_number(v));
        }
        let texty = info.iface(EDITABLE)
            || matches!(
                info.role.as_str(),
                "text" | "entry" | "password text" | "spin button" | "paragraph" | "terminal"
            );
        if info.iface(TEXT) && texty {
            return self.text(o).await.ok();
        }
        None
    }

    pub async fn text(&self, o: &Obj) -> Result<String, String> {
        self.call::<_, String>(o, TEXT, "GetText", &(0i32, -1i32))
            .await
    }

    pub async fn caret(&self, o: &Obj) -> i32 {
        self.prop(o, TEXT, "CaretOffset")
            .await
            .ok()
            .and_then(|v| i32::try_from(v).ok())
            .unwrap_or(-1)
    }

    pub async fn char_count(&self, o: &Obj) -> i32 {
        self.prop(o, TEXT, "CharacterCount")
            .await
            .ok()
            .and_then(|v| i32::try_from(v).ok())
            .unwrap_or(0)
    }

    pub async fn insert_text(&self, o: &Obj, at: i32, text: &str) -> Result<bool, String> {
        let cached = self.toolkits.borrow().get(&o.bus).cloned();
        let toolkit = if let Some(tk) = cached {
            tk
        } else {
            let root = Obj {
                bus: o.bus.clone(),
                path: "/org/a11y/atspi/accessible/root".into(),
            };
            let tk = self
                .prop(&root, "org.a11y.atspi.Application", "ToolkitName")
                .await
                .ok()
                .and_then(|v| String::try_from(v).ok())
                .unwrap_or_default();
            self.toolkits.borrow_mut().insert(o.bus.clone(), tk.clone());
            tk
        };
        self.call::<_, bool>(
            o,
            EDITABLE,
            "InsertText",
            &(at, text, insert_length(&toolkit, text)),
        )
        .await
    }

    pub async fn set_text(&self, o: &Obj, text: &str) -> Result<bool, String> {
        self.call::<_, bool>(o, EDITABLE, "SetTextContents", &(text,))
            .await
    }

    pub async fn delete_text(&self, o: &Obj, start: i32, end: i32) -> Result<bool, String> {
        self.call::<_, bool>(o, EDITABLE, "DeleteText", &(start, end))
            .await
    }

    pub async fn set_caret(&self, o: &Obj, at: i32) -> Result<bool, String> {
        self.call::<_, bool>(o, TEXT, "SetCaretOffset", &(at,))
            .await
    }

    pub async fn select_text(&self, o: &Obj, start: i32, end: i32) -> Result<bool, String> {
        let n: i32 = self
            .call::<_, i32>(o, TEXT, "GetNSelections", &())
            .await
            .unwrap_or(0);
        if n > 0 {
            self.call::<_, bool>(o, TEXT, "SetSelection", &(0i32, start, end))
                .await
        } else {
            self.call::<_, bool>(o, TEXT, "AddSelection", &(start, end))
                .await
        }
    }

    /// The selection's (start, end), if any.
    pub async fn text_selection(&self, o: &Obj) -> Option<(i32, i32)> {
        let n: i32 = self
            .call::<_, i32>(o, TEXT, "GetNSelections", &())
            .await
            .unwrap_or(0);
        if n == 0 {
            return None;
        }
        self.call::<_, (i32, i32)>(o, TEXT, "GetSelection", &(0i32,))
            .await
            .ok()
    }

    pub async fn actions(&self, o: &Obj) -> Vec<String> {
        match self
            .call::<_, Vec<(String, String, String)>>(o, ACTION, "GetActions", &())
            .await
        {
            Ok(v) => v.into_iter().map(|(n, _, _)| n).collect(),
            Err(_) => {
                let n: i32 = self
                    .prop(o, ACTION, "NActions")
                    .await
                    .ok()
                    .and_then(|v| i32::try_from(v).ok())
                    .unwrap_or(0);
                let futs = (0..n).map(|i| async move {
                    self.call::<_, String>(o, ACTION, "GetName", &(i,))
                        .await
                        .unwrap_or_default()
                });
                join_all(futs).await
            }
        }
    }

    pub async fn do_action(&self, o: &Obj, i: i32) -> Result<bool, String> {
        self.call::<_, bool>(o, ACTION, "DoAction", &(i,)).await
    }

    pub async fn extents(&self, o: &Obj, coord: u32) -> Option<(i32, i32, i32, i32)> {
        self.call::<_, (i32, i32, i32, i32)>(o, COMPONENT, "GetExtents", &(coord,))
            .await
            .ok()
    }

    pub async fn at_point(&self, o: &Obj, x: i32, y: i32, coord: u32) -> Option<Obj> {
        let (bus, path) = self
            .call::<_, (String, OwnedObjectPath)>(
                o,
                COMPONENT,
                "GetAccessibleAtPoint",
                &(x, y, coord),
            )
            .await
            .ok()?;
        (path.as_str() != NULL_PATH).then(|| Obj {
            bus,
            path: path.as_str().to_string(),
        })
    }

    pub async fn current_value(&self, o: &Obj) -> Option<f64> {
        self.prop(o, VALUE, "CurrentValue")
            .await
            .ok()
            .and_then(|v| f64::try_from(v).ok())
    }

    pub async fn value_range(&self, o: &Obj) -> (f64, f64, f64) {
        let (min, max, inc) = futures_util::join!(
            self.prop(o, VALUE, "MinimumValue"),
            self.prop(o, VALUE, "MaximumValue"),
            self.prop(o, VALUE, "MinimumIncrement"),
        );
        (
            min.ok().and_then(|v| f64::try_from(v).ok()).unwrap_or(0.0),
            max.ok().and_then(|v| f64::try_from(v).ok()).unwrap_or(0.0),
            inc.ok().and_then(|v| f64::try_from(v).ok()).unwrap_or(0.0),
        )
    }

    pub async fn set_current_value(&self, o: &Obj, v: f64) -> Result<(), String> {
        self.set_prop(o, VALUE, "CurrentValue", Value::from(v))
            .await
    }

    pub async fn select_child(&self, o: &Obj, i: i32) -> Result<bool, String> {
        self.call::<_, bool>(o, SELECTION, "SelectChild", &(i,))
            .await
    }

    /// The first selected child (for a combo box, its chosen item).
    pub async fn selected_child(&self, o: &Obj) -> Option<Obj> {
        let (bus, path) = self
            .call::<_, (String, OwnedObjectPath)>(o, SELECTION, "GetSelectedChild", &(0i32,))
            .await
            .ok()?;
        (path.as_str() != NULL_PATH).then(|| Obj {
            bus,
            path: path.as_str().to_string(),
        })
    }

    pub async fn index_in_parent(&self, o: &Obj) -> i32 {
        self.call::<_, i32>(o, ACCESSIBLE, "GetIndexInParent", &())
            .await
            .unwrap_or(-1)
    }

    /// Every app with its pid and its top-level windows (frames, dialogs, alerts), in one concurrent pass.
    pub async fn toplevels(&self) -> Vec<TopLevel> {
        let apps = self.apps().await;
        let per_app = join_all(apps.iter().map(|app| async move {
            let (pid, app_name, kids) =
                futures_util::join!(self.pid(&app.bus), self.name(app), self.children(app));
            let infos = join_all(kids.iter().map(|k| async move {
                let (role, name, states) =
                    futures_util::join!(self.role(k), self.name(k), self.states(k));
                (k.clone(), role.unwrap_or_default(), name, states)
            }))
            .await;
            infos
                .into_iter()
                .filter(|(_, role, _, _)| {
                    matches!(
                        role.as_str(),
                        "frame"
                            | "window"
                            | "dialog"
                            | "alert"
                            | "file chooser"
                            | "color chooser"
                            | "font chooser"
                    )
                })
                .map(|(obj, role, title, states)| TopLevel {
                    obj,
                    role,
                    title,
                    states,
                    pid: pid.unwrap_or(0),
                    app: app_name.clone(),
                })
                .collect::<Vec<_>>()
        }))
        .await;
        per_app.into_iter().flatten().collect()
    }

    /// Bulk AT-SPI2 cache read (`org.a11y.atspi.Cache.GetItems`): fetches an app's full structural tree in one D-Bus
    /// round trip, supporting both the modern AT-SPI2 2.34+ wire format (`a((so)(so)(so)iiassusau)`) and the legacy
    /// format (`a((so)(so)(so)a(so)assusau)`), then fills only dynamic `value`, `table_size`, and `cell_pos` fields.
    /// Returns `None` when the app doesn't expose the cache interface, omits `root`, or has incomplete child counts.
    async fn walk_cached(&self, root: &Obj, max_depth: usize, cap: usize) -> Option<Tree> {
        let cache_obj = Obj {
            bus: root.bus.clone(),
            path: "/org/a11y/atspi/cache".into(),
        };
        let reply = self
            .conn
            .call_method(
                Some(cache_obj.bus.as_str()),
                cache_obj.path.as_str(),
                Some(CACHE),
                "GetItems",
                &(),
            )
            .await
            .ok()?;
        let body = reply.body();
        let (mut by_obj, expected_counts) =
            if let Ok(modern) = body.deserialize::<Vec<ModernCacheItem>>() {
                build_cache_map_modern(modern)
            } else if let Ok(legacy) = body.deserialize::<Vec<LegacyCacheItem>>() {
                (build_cache_map_legacy(legacy), HashMap::new())
            } else {
                return None;
            };
        if by_obj.is_empty() {
            return None;
        }
        let root_info = by_obj.remove(root)?;
        let mut tree = Tree { nodes: vec![] };
        tree.nodes.push(Node {
            obj: root.clone(),
            info: root_info,
            kids: vec![],
        });
        let mut level = vec![0usize];
        let mut depth = 0;
        while !level.is_empty() && depth < max_depth && tree.nodes.len() < cap {
            let mut new_level = vec![];
            for &i in &level {
                let showing = i == 0
                    || tree.nodes[i].info.has(state::SHOWING)
                    || tree.nodes[i].info.role == "menu bar";
                if !showing {
                    continue;
                }
                if let Some(&want) = expected_counts.get(&tree.nodes[i].obj) {
                    if want < 0 || tree.nodes[i].info.children.len() != want as usize {
                        return None;
                    }
                }
                // Virtualized trees/tables with MANAGES_DESCENDANTS may omit children from the static cache.
                if tree.nodes[i].info.has(state::MANAGES_DESCENDANTS)
                    && tree.nodes[i].info.children.is_empty()
                {
                    return None;
                }
                let kids = tree.nodes[i].info.children.clone();
                for c in kids {
                    if tree.nodes.len() >= cap {
                        break;
                    }
                    let Some(info) = by_obj.remove(&c) else {
                        // Missing child from cache: fall back to live walk so subtrees aren't silently lost.
                        return None;
                    };
                    let idx = tree.nodes.len();
                    tree.nodes.push(Node {
                        obj: c,
                        info,
                        kids: vec![],
                    });
                    tree.nodes[i].kids.push(idx);
                    new_level.push(idx);
                }
            }
            level = new_level;
            depth += 1;
        }
        // Populate only the dynamic fields (value, table_size, cell_pos) on nodes whose interfaces need them.
        let need_extra: Vec<usize> = (0..tree.nodes.len())
            .filter(|&i| {
                let info = &tree.nodes[i].info;
                info.iface(TABLE)
                    || info.iface(TABLE_CELL)
                    || info.iface(EDITABLE)
                    || (info.iface(VALUE) && !info.iface(TEXT))
                    || (info.role == "combo box" && info.iface(SELECTION))
                    || (info.iface(TEXT)
                        && matches!(
                            info.role.as_str(),
                            "text"
                                | "entry"
                                | "password text"
                                | "spin button"
                                | "paragraph"
                                | "terminal"
                        ))
            })
            .collect();
        for chunk in need_extra.chunks(WALK_CONCURRENCY) {
            let futs = chunk.iter().map(|&idx| {
                let o = tree.nodes[idx].obj.clone();
                let info = tree.nodes[idx].info.clone();
                async move {
                    let val_f = self.value_of(&o, &info);
                    let table_f = async {
                        if info.iface(TABLE) {
                            self.table_size(&o).await
                        } else {
                            None
                        }
                    };
                    let cell_f = async {
                        if info.iface(TABLE_CELL) {
                            self.cell_position(&o).await
                        } else {
                            None
                        }
                    };
                    (idx, futures_util::join!(val_f, table_f, cell_f))
                }
            });
            for (idx, (val, ts, cp)) in join_all(futs).await {
                tree.nodes[idx].info.value = val;
                tree.nodes[idx].info.table_size = ts;
                tree.nodes[idx].info.cell_pos = cp;
            }
        }
        Some(tree)
    }

    /// The tree under `root`: uses bulk `org.a11y.atspi.Cache.GetItems` when the app exposes it,
    /// falling back to bounded-concurrency level-by-level `Properties.GetAll` traversal.
    pub async fn walk(&self, root: &Obj, max_depth: usize, cap: usize) -> Tree {
        if let Some(tree) = self.walk_cached(root, max_depth, cap).await {
            return tree;
        }
        let mut tree = Tree { nodes: vec![] };
        let Ok(info) = self.info_inner(root, true, true).await else {
            return tree;
        };
        tree.nodes.push(Node {
            obj: root.clone(),
            info,
            kids: vec![],
        });
        let mut level = vec![0usize];
        let mut depth = 0;
        while !level.is_empty() && depth < max_depth && tree.nodes.len() < cap {
            let mut next: Vec<(usize, Obj)> = vec![];
            for &i in &level {
                // A subtree the app isn't showing (a closed menu, a hidden page) is left out.
                let showing = i == 0
                    || tree.nodes[i].info.has(state::SHOWING)
                    || tree.nodes[i].info.role == "menu bar";
                if !showing {
                    continue;
                }
                for c in tree.nodes[i].info.children.clone() {
                    next.push((i, c));
                }
            }
            next.truncate(cap.saturating_sub(tree.nodes.len()));
            let mut infos = Vec::with_capacity(next.len());
            for chunk in next.chunks(WALK_CONCURRENCY) {
                infos.extend(
                    join_all(chunk.iter().map(|(_, o)| self.info_inner(o, true, false))).await,
                );
            }
            let mut new_level = vec![];
            for ((parent, obj), info) in next.into_iter().zip(infos) {
                let Ok(info) = info else { continue };
                let idx = tree.nodes.len();
                tree.nodes.push(Node {
                    obj,
                    info,
                    kids: vec![],
                });
                tree.nodes[parent].kids.push(idx);
                new_level.push(idx);
            }
            level = new_level;
            depth += 1;
        }
        tree
    }

    /// Every descendant of `root` (including hidden ones, such as a closed menu's items) whose name is `name`, any case,
    /// up to `max_depth` levels down.
    pub async fn find_named(&self, root: &Obj, name: &str, max_depth: usize) -> Vec<(Obj, Info)> {
        let mut out = vec![];
        let mut level = vec![root.clone()];
        for _ in 0..max_depth {
            let kids: Vec<Obj> = join_all(level.iter().map(|o| self.children(o)))
                .await
                .into_iter()
                .flatten()
                .collect();
            if kids.is_empty() {
                break;
            }
            let infos = join_all(kids.iter().map(|k| self.info(k, false))).await;
            for (k, i) in kids.iter().zip(infos) {
                if let Ok(i) = i {
                    if i.name.trim().eq_ignore_ascii_case(name.trim()) {
                        out.push((k.clone(), i));
                    }
                }
            }
            if !out.is_empty() {
                break;
            }
            level = kids;
        }
        out
    }
}

pub struct TopLevel {
    pub obj: Obj,
    pub role: String,
    pub title: String,
    pub states: u64,
    pub pid: u32,
    pub app: String,
}

pub struct Node {
    pub obj: Obj,
    pub info: Info,
    pub kids: Vec<usize>,
}

pub struct Tree {
    pub nodes: Vec<Node>,
}

// Vendor-defined roles can report the same display name as a standard control.
// Keep their numeric identity distinct on both paths. A cache with no vendor
// name cannot confirm a live vendor reference, so that comparison stays stale.
#[derive(Debug, PartialEq)]
struct Role {
    name: String,
    nonstandard: bool,
}

fn cache_role(id: u32) -> Role {
    match role_name_from_id(id) {
        None | Some("invalid" | "unknown" | "extended") => Role {
            name: format!("atspi-role-{id}"),
            nonstandard: true,
        },
        Some(role) => Role {
            name: role.to_owned(),
            nonstandard: false,
        },
    }
}

async fn live_role(
    id: zbus::Result<u32>,
    name: impl std::future::Future<Output = Result<String, String>>,
) -> Result<Role, String> {
    let mut role = match id {
        Ok(id) => cache_role(id),
        // Only an explicit unsupported-method reply permits a legacy name.
        // A timeout or a malformed reply cannot confirm a cached identity.
        Err(zbus::Error::MethodError(kind, _, _))
            if matches!(
                kind.as_str(),
                "org.freedesktop.DBus.Error.UnknownMethod"
                    | "org.freedesktop.DBus.Error.NotSupported"
            ) =>
        {
            return Ok(Role {
                name: name.await?,
                nonstandard: false,
            });
        }
        Err(e) => return Err(e.to_string()),
    };
    if role.nonstandard {
        role.name.push(':');
        role.name.push_str(&name.await?);
    }
    Ok(role)
}

async fn guarded_value(
    info: &Info,
    read: impl std::future::Future<Output = Option<String>>,
) -> Option<String> {
    if info.nonstandard_role {
        None
    } else if info.role == "password text" {
        info.iface(TEXT).then(String::new)
    } else {
        read.await
    }
}

/// Standard AT-SPI2 `AtspiRole` numeric ID -> canonical role name string (from `atspi-constants.h`).
#[rustfmt::skip]
pub fn role_name_from_id(id: u32) -> Option<&'static str> {
    const ROLES: &[&str] = &[
        "invalid", "accelerator label", "alert", "animation", "arrow", "calendar", "canvas", "check box",
        "check menu item", "color chooser", "column header", "combo box", "date editor", "desktop icon",
        "desktop frame", "dial", "dialog", "directory pane", "drawing area", "file chooser", "filler",
        "focus traversable", "font chooser", "frame", "glass pane", "html container", "icon", "image",
        "internal frame", "label", "layered pane", "list", "list item", "menu", "menu bar", "menu item",
        "option pane", "page tab", "page tab list", "panel", "password text", "popup menu", "progress bar",
        "push button", "radio button", "radio menu item", "root pane", "row header", "scroll bar",
        "scroll pane", "separator", "slider", "spin button", "split pane", "status bar", "table",
        "table cell", "table column header", "table row header", "tearoff menu item", "terminal", "text",
        "toggle button", "tool bar", "tool tip", "tree", "tree table", "unknown", "viewport", "window",
        "extended", "header", "footer", "paragraph", "ruler", "application", "autocomplete", "editbar",
        "embedded", "entry", "chart", "caption", "document frame", "heading", "page", "section",
        "redundant object", "form", "link", "input method window", "table row", "tree item",
        "document spreadsheet", "document presentation", "document text", "document web", "document email",
        "comment", "list box", "grouping", "image map", "notification", "info bar", "level bar", "title bar",
        "block quote", "audio", "video", "definition", "article", "landmark", "log", "marquee", "math",
        "rating", "timer", "static", "math fraction", "math root", "subscript", "superscript",
        "description list", "description term", "description value", "footnote", "content deletion",
        "content insertion", "mark", "suggestion", "push button menu", "switch",
    ];
    ROLES.get(id as usize).copied()
}

/// 0.18518517911434174 prints as 0.19; whole numbers print without a point.
pub fn format_number(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e15 {
        return format!("{}", v as i64);
    }
    let mut t = format!("{v:.2}");
    while t.ends_with('0') {
        t.pop();
    }
    if t.ends_with('.') {
        t.pop();
    }
    t
}

type RawObj = (String, OwnedObjectPath);
type LegacyCacheItem = (
    RawObj,
    RawObj,
    RawObj,
    Vec<RawObj>,
    Vec<String>,
    String,
    u32,
    String,
    Vec<u32>,
);
type ModernCacheItem = (
    RawObj,
    RawObj,
    RawObj,
    i32,
    i32,
    Vec<String>,
    String,
    u32,
    String,
    Vec<u32>,
);

fn states_from_words(states_raw: &[u32]) -> u64 {
    states_raw.first().copied().unwrap_or(0) as u64
        | ((states_raw.get(1).copied().unwrap_or(0) as u64) << 32)
}

fn build_cache_map_legacy(items: Vec<LegacyCacheItem>) -> HashMap<Obj, Info> {
    let mut by_obj: HashMap<Obj, Info> = HashMap::with_capacity(items.len());
    for (obj_raw, _app, _parent, kids_raw, ifaces, name, role_id, description, states_raw) in items
    {
        let obj = Obj {
            bus: obj_raw.0,
            path: obj_raw.1.as_str().to_string(),
        };
        let role = cache_role(role_id);
        by_obj.insert(
            obj,
            Info {
                role: role.name,
                nonstandard_role: role.nonstandard,
                name,
                description,
                states: states_from_words(&states_raw),
                ifaces,
                children: Atspi::objs(kids_raw),
                value: None,
                table_size: None,
                cell_pos: None,
            },
        );
    }
    by_obj
}

fn build_cache_map_modern(items: Vec<ModernCacheItem>) -> (HashMap<Obj, Info>, HashMap<Obj, i32>) {
    let mut by_obj: HashMap<Obj, Info> = HashMap::with_capacity(items.len());
    let mut expected_counts: HashMap<Obj, i32> = HashMap::with_capacity(items.len());
    let mut by_parent: HashMap<Obj, Vec<(i32, Obj)>> = HashMap::new();
    for (
        obj_raw,
        _app,
        parent_raw,
        index_in_parent,
        child_count,
        ifaces,
        name,
        role_id,
        description,
        states_raw,
    ) in items
    {
        let obj = Obj {
            bus: obj_raw.0,
            path: obj_raw.1.as_str().to_string(),
        };
        let parent_path = parent_raw.1.as_str();
        if !parent_raw.0.is_empty() && !parent_path.ends_with("/null") {
            let parent = Obj {
                bus: parent_raw.0,
                path: parent_path.to_string(),
            };
            by_parent.entry(parent).or_default().push((index_in_parent, obj.clone()));
        }
        expected_counts.insert(obj.clone(), child_count);
        let role = cache_role(role_id);
        by_obj.insert(
            obj,
            Info {
                role: role.name,
                nonstandard_role: role.nonstandard,
                name,
                description,
                states: states_from_words(&states_raw),
                ifaces,
                children: Vec::new(),
                value: None,
                table_size: None,
                cell_pos: None,
            },
        );
    }
    for (parent, mut kids) in by_parent {
        kids.sort_by_key(|(idx, _)| *idx);
        if let Some(info) = by_obj.get_mut(&parent) {
            info.children = kids.into_iter().map(|(_, o)| o).collect();
        }
    }
    (by_obj, expected_counts)
}

/// InsertText's length. GTK, and the toolkits that speak AT-SPI through ATK, take it as bytes of UTF-8 and cut the text
/// there; Qt cuts or pads its UTF-16 string to it.
fn insert_length(toolkit: &str, text: &str) -> i32 {
    if toolkit.to_lowercase().starts_with("qt") {
        text.encode_utf16().count() as i32
    } else {
        text.len() as i32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw_obj(bus: &str, path: &str) -> RawObj {
        (bus.to_string(), OwnedObjectPath::try_from(path).unwrap())
    }

    #[test]
    fn live_role_uses_cache_identity_without_a_second_query() {
        for (id, name) in [
            (79, "entry"),
            (61, "text"),
            (40, "password text"),
            (43, "push button"),
        ] {
            let role =
                async_io::block_on(live_role(Ok(id), async { panic!("unexpected name query") }))
                    .unwrap();
            assert_eq!(role.name, name);
            assert_eq!(Some(role.name.as_str()), role_name_from_id(id));
        }
    }

    #[test]
    fn unknown_ids_never_match_a_standard_role_or_each_other_by_name() {
        let role = |id| async_io::block_on(live_role(Ok(id), async { Ok("text".into()) })).unwrap();
        assert_ne!(role(61), role(70));
        assert_ne!(role(999), role(1000));
        assert_ne!(role(0), role(67));
        assert_ne!(role(40), role(999));
        assert_ne!(cache_role(999), cache_role(1000));
        assert_ne!(cache_role(70), role(70));
        assert_eq!(cache_role(61), role(61));
    }

    fn method_error(kind: &str) -> zbus::Error {
        let msg = zbus::Message::method_call("/test", "GetRole")
            .unwrap()
            .build(&())
            .unwrap();
        zbus::Error::MethodError(kind.to_owned().try_into().unwrap(), None, msg)
    }

    #[test]
    fn transient_role_errors_cannot_match_a_cached_text_field() {
        for error in [
            method_error("org.freedesktop.DBus.Error.NoReply"),
            method_error("org.freedesktop.DBus.Error.AccessDenied"),
            zbus::Error::Failure("org.freedesktop.DBus.Error.UnknownMethod".into()),
            zbus::Error::IncorrectEndian,
        ] {
            let result = async_io::block_on(live_role(Err(error), async {
                panic!("a name could falsely confirm a cached field")
            }));
            assert!(result.is_err());
        }
    }

    #[test]
    fn legacy_name_lookup_only_when_numeric_lookup_is_unavailable() {
        for kind in ["UnknownMethod", "NotSupported"] {
            let error = method_error(&format!("org.freedesktop.DBus.Error.{kind}"));
            let role = async_io::block_on(live_role(Err(error), async {
                Ok("atspi-role-editor".to_owned())
            }))
            .unwrap();
            assert_eq!(role.name, "atspi-role-editor");
            assert!(!role.nonstandard);
        }
    }

    #[test]
    fn protected_and_unclassified_fields_skip_the_value_query() {
        for id in [40, 67, 70, 999] {
            let role = cache_role(id);
            let info = Info {
                role: role.name,
                nonstandard_role: role.nonstandard,
                ifaces: vec![EDITABLE.to_owned(), TEXT.to_owned()],
                ..Default::default()
            };
            let value =
                async_io::block_on(guarded_value(&info, async { panic!("unexpected GetText") }));
            assert_eq!(value, (id == 40).then(String::new));
        }
    }

    #[test]
    fn both_cache_formats_match_the_live_gtk_text_field() {
        let mut modern: ModernCacheItem = Default::default();
        let mut legacy: LegacyCacheItem = Default::default();
        modern.0 = raw_obj(":1.1", "/field");
        legacy.0 = modern.0.clone();
        modern.7 = 61;
        legacy.6 = 61;
        let live = async_io::block_on(live_role(Ok(61), async { Ok("text box".into()) })).unwrap();
        for map in [
            build_cache_map_modern(vec![modern]).0,
            build_cache_map_legacy(vec![legacy]),
        ] {
            let field = map.values().next().unwrap();
            assert_eq!(field.role, live.name);
            assert!(!field.nonstandard_role);
        }
    }

    #[test]
    fn cache_map_reconstructs_modern_and_legacy_atspi_wire_formats() {
        let app = raw_obj(":1.9", "/org/a11y/atspi/accessible/root");
        let null = raw_obj("", "/org/a11y/atspi/null");
        let win = raw_obj(":1.9", "/org/a11y/atspi/accessible/1");
        let btn_a = raw_obj(":1.9", "/org/a11y/atspi/accessible/2");
        let btn_b = raw_obj(":1.9", "/org/a11y/atspi/accessible/3");

        let modern = vec![
            (win.clone(), app.clone(), null.clone(), 0, 2, vec![], "Win".into(), 23, "".into(), vec![0, 0]),
            (btn_b.clone(), app.clone(), win.clone(), 1, 0, vec![], "Second".into(), 43, "".into(), vec![0, 0]),
            (btn_a.clone(), app.clone(), win.clone(), 0, 0, vec![], "First".into(), 43, "".into(), vec![0, 0]),
        ];
        let (map, counts) = build_cache_map_modern(modern);
        let win_obj = Obj { bus: ":1.9".into(), path: "/org/a11y/atspi/accessible/1".into() };
        assert_eq!(counts.get(&win_obj), Some(&2));
        let kids = &map[&win_obj].children;
        assert_eq!(kids.len(), 2);
        assert_eq!(kids[0].path, "/org/a11y/atspi/accessible/2");
        assert_eq!(kids[1].path, "/org/a11y/atspi/accessible/3");

        let legacy = vec![
            (win.clone(), app.clone(), null, vec![btn_a.clone(), btn_b.clone()], vec![], "Win".into(), 23, "".into(), vec![0, 0]),
            (btn_a, app.clone(), win.clone(), vec![], vec![], "First".into(), 43, "".into(), vec![0, 0]),
            (btn_b, app, win, vec![], vec![], "Second".into(), 43, "".into(), vec![0, 0]),
        ];
        let legacy_map = build_cache_map_legacy(legacy);
        assert_eq!(legacy_map[&win_obj].children.len(), 2);
        assert_eq!(legacy_map[&win_obj].children[0].path, "/org/a11y/atspi/accessible/2");
    }

    #[test]
    fn an_insert_is_as_long_as_the_toolkit_counts() {
        let text = "caf\u{e9} \u{2013} \u{1f600}";
        assert_eq!(insert_length("gtk", text), 14);
        assert_eq!(insert_length("GTK", text), 14);
        assert_eq!(insert_length("", text), 14);
        assert_eq!(insert_length("Qt", text), 9);
        assert_eq!(insert_length("qt6", "plain"), 5);
    }

    #[test]
    fn role_ids_map_to_canonical_atspi_names() {
        assert_eq!(role_name_from_id(0), Some("invalid"));
        assert_eq!(role_name_from_id(7), Some("check box"));
        assert_eq!(role_name_from_id(23), Some("frame"));
        assert_eq!(role_name_from_id(43), Some("push button"));
        assert_eq!(role_name_from_id(55), Some("table"));
        assert_eq!(role_name_from_id(56), Some("table cell"));
        assert_eq!(role_name_from_id(61), Some("text"));
        assert_eq!(role_name_from_id(79), Some("entry"));
        assert_eq!(role_name_from_id(130), Some("switch"));
        assert_eq!(role_name_from_id(131), None);
    }
}
