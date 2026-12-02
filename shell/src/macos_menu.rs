//! macOS 主菜单栏与快捷键。
//!
//! macOS 上绝大多数系统级快捷键（⌘C/⌘V/⌘X/⌘A/⌘Z、⌘M/⌘W/⌘Q、⌃⌘F 等）都不是
//! WebView 自己处理的，而是 NSMenu 上的 key equivalent：NSApplication 先交给主菜单，
//! 再由菜单项把 action 发给 first responder 或触发自定义事件。
//!
//! 无边框窗口（`with_decorations(false)`）在 tao 里对应的 NSWindowStyleMask 只有
//! `Borderless | Resizable | Miniaturizable`——没有 `Titled` 和 `Closable`，也没有系统
//! 标题栏按钮。因此窗口类菜单项**不能**直接用 `PredefinedMenuItem`：
//!   * `PredefinedMenuItem::minimize` 发 `performMiniaturize:`，无系统按钮时可能无效；
//!   * `PredefinedMenuItem::maximize` 发 `performZoom:`，无 `Titled` 时不生效；
//!   * `PredefinedMenuItem::fullscreen` 发 `toggleFullScreen:`，无 `Titled` 时不生效；
//!   * `PredefinedMenuItem::close_window` 发 `performClose:`，无 `Closable` 时会被灰掉。
//!
//! 正确做法是把这几项建成自定义 `MenuItem`，经 `MenuEvent` 唤醒主事件循环，再调
//! `tao::window::Window` 的对应方法（tao 内部已为无边框窗口做了 styleMask/frame 适配）。
//!
//! 同时注意**不要**把前端自己管理的快捷键绑进 NSMenu，否则事件在到 WKWebView 前就被吃掉：
//!   * `⌘=` / `⌘-` / `⌘0`：前端 `useViewZoom` / `useUiLayout` 分区缩放与重置布局；
//!   * `⌘S` / `⌘F` / `⌘G`：前端 `CodeView` 保存、搜索、跳行；
//!   * `⌘B`：前端 `Chat` 后台运行；
//!   * `⇧⌘L`：前端主题切换。

use std::sync::{Arc, Mutex};

use muda::accelerator::{Accelerator, Code, Modifiers};
use muda::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};

const ID_OPEN_FOLDER: &str = "oc.file.open_folder";
const ID_CLOSE_WINDOW: &str = "oc.file.close_window";
const ID_RELOAD: &str = "oc.view.reload";
const ID_TOGGLE_FULLSCREEN: &str = "oc.view.toggle_fullscreen";
const ID_MINIMIZE: &str = "oc.window.minimize";
const ID_TOGGLE_MAXIMIZE: &str = "oc.window.toggle_maximize";

/// 主循环需要执行的自定义 macOS 菜单命令。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MacMenuAction {
    OpenFolder,
    CloseWindow,
    Reload,
    ToggleFullscreen,
    Minimize,
    ToggleMaximize,
}

static QUEUE: Mutex<Vec<MacMenuAction>> = Mutex::new(Vec::new());

/// 把菜单 ID 解析成动作；不认识的 ID（如预定义项）返回 None。
pub(crate) fn parse_action(id: &str) -> Option<MacMenuAction> {
    match id {
        ID_OPEN_FOLDER => Some(MacMenuAction::OpenFolder),
        ID_CLOSE_WINDOW => Some(MacMenuAction::CloseWindow),
        ID_RELOAD => Some(MacMenuAction::Reload),
        ID_TOGGLE_FULLSCREEN => Some(MacMenuAction::ToggleFullscreen),
        ID_MINIMIZE => Some(MacMenuAction::Minimize),
        ID_TOGGLE_MAXIMIZE => Some(MacMenuAction::ToggleMaximize),
        _ => None,
    }
}

fn enqueue(action: MacMenuAction) {
    let mut guard = match QUEUE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.push(action);
}

/// 取出当前排队的菜单动作，交给主事件循环执行。
pub(crate) fn take_actions() -> Vec<MacMenuAction> {
    let mut guard = match QUEUE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.drain(..).collect()
}

/// 安装 macOS 主菜单栏并挂接事件回调。
///
/// 菜单必须活到进程结束：muda 的 Drop 会把主菜单从 NSApp 上摘掉，所以最后 leak 掉。
pub(crate) fn install<F>(app_title: &str, wake: F)
where
    F: Fn() + Send + Sync + 'static,
{
    let wake = Arc::new(wake);
    MenuEvent::set_event_handler(Some(Arc::new(move |event: MenuEvent| {
        if let Some(action) = parse_action(event.id().as_ref()) {
            enqueue(action);
            wake();
        }
    })));

    let app_menu = Submenu::new(app_title, true);
    let _ = app_menu.append_items(&[
        &PredefinedMenuItem::about(Some("关于 OpenCode 工作台"), None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::services(None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::hide(Some("隐藏 OpenCode 工作台")),
        &PredefinedMenuItem::hide_others(Some("隐藏其他")),
        &PredefinedMenuItem::show_all(Some("全部显示")),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::quit(Some("退出 OpenCode 工作台")),
    ]);

    let open_folder = MenuItem::with_id(
        ID_OPEN_FOLDER,
        "打开文件夹…",
        true,
        Some(Accelerator::new(Modifiers::META, Code::KeyO)),
    );
    let close_window = MenuItem::with_id(
        ID_CLOSE_WINDOW,
        "关闭窗口",
        true,
        Some(Accelerator::new(Modifiers::META, Code::KeyW)),
    );
    let file_menu = Submenu::new("文件", true);
    let _ = file_menu.append_items(&[
        &open_folder,
        &PredefinedMenuItem::separator(),
        &close_window,
    ]);

    let edit_menu = Submenu::new("编辑", true);
    let _ = edit_menu.append_items(&[
        &PredefinedMenuItem::undo(Some("撤销")),
        &PredefinedMenuItem::redo(Some("重做")),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::cut(Some("剪切")),
        &PredefinedMenuItem::copy(Some("复制")),
        &PredefinedMenuItem::paste(Some("粘贴")),
        &PredefinedMenuItem::paste_and_match_style(Some("粘贴并匹配样式")),
        &PredefinedMenuItem::delete(Some("删除")),
        &PredefinedMenuItem::select_all(Some("全选")),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::emoji_and_symbols(Some("表情与符号")),
    ]);

    let reload = MenuItem::with_id(
        ID_RELOAD,
        "重新加载",
        true,
        Some(Accelerator::new(Modifiers::META, Code::KeyR)),
    );
    let toggle_fullscreen = MenuItem::with_id(
        ID_TOGGLE_FULLSCREEN,
        "切换全屏",
        true,
        Some(Accelerator::new(
            Modifiers::CONTROL | Modifiers::META,
            Code::KeyF,
        )),
    );
    let view_menu = Submenu::new("显示", true);
    let _ = view_menu.append_items(&[
        &reload,
        &PredefinedMenuItem::separator(),
        &toggle_fullscreen,
    ]);

    let minimize = MenuItem::with_id(
        ID_MINIMIZE,
        "最小化",
        true,
        Some(Accelerator::new(Modifiers::META, Code::KeyM)),
    );
    let toggle_maximize = MenuItem::with_id(
        ID_TOGGLE_MAXIMIZE,
        "最大化 / 还原",
        true,
        Some(Accelerator::new(
            Modifiers::CONTROL | Modifiers::META,
            Code::KeyM,
        )),
    );
    let window_menu = Submenu::new("窗口", true);
    let _ = window_menu.append_items(&[
        &minimize,
        &toggle_maximize,
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::bring_all_to_front(Some("前置全部窗口")),
    ]);

    let menu = Menu::new();
    let _ = menu.append_items(&[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu]);
    menu.init_for_nsapp();
    // 必须在 init_for_nsapp() 之后注册：muda 通过 NSApp.mainMenu().delegate() 查找对应 NSMenu，
    // 提前调会找不到主菜单而静默失效。注册后系统会自动在「窗口」底部维护窗口列表与平铺入口。
    window_menu.set_as_windows_menu_for_nsapp();
    std::mem::forget(menu);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_known_menu_ids() {
        assert_eq!(parse_action(ID_OPEN_FOLDER), Some(MacMenuAction::OpenFolder));
        assert_eq!(parse_action(ID_CLOSE_WINDOW), Some(MacMenuAction::CloseWindow));
        assert_eq!(parse_action(ID_RELOAD), Some(MacMenuAction::Reload));
        assert_eq!(
            parse_action(ID_TOGGLE_FULLSCREEN),
            Some(MacMenuAction::ToggleFullscreen)
        );
        assert_eq!(parse_action(ID_MINIMIZE), Some(MacMenuAction::Minimize));
        assert_eq!(
            parse_action(ID_TOGGLE_MAXIMIZE),
            Some(MacMenuAction::ToggleMaximize)
        );
        assert_eq!(parse_action("unknown"), None);
        assert_eq!(parse_action(""), None);
    }

    #[test]
    fn queue_preserves_order_and_drains() {
        let _ = take_actions();
        enqueue(MacMenuAction::Minimize);
        enqueue(MacMenuAction::ToggleMaximize);
        enqueue(MacMenuAction::CloseWindow);
        assert_eq!(
            take_actions(),
            vec![
                MacMenuAction::Minimize,
                MacMenuAction::ToggleMaximize,
                MacMenuAction::CloseWindow,
            ]
        );
        assert!(take_actions().is_empty());
    }
}
