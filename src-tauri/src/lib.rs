mod sync;
mod vault;

#[tauri::command]
fn open_logs_dir(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;

    let dir = app
        .path()
        .app_log_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;

    let opener = if cfg!(target_os = "windows") {
        "explorer"
    } else if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "linux") {
        "xdg-open"
    } else {
        return Err("Opening the log folder is only supported on desktop".to_string());
    };

    std::process::Command::new(opener)
        .arg(&dir)
        .spawn()
        .map_err(|error| error.to_string())?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(vault::VaultState::default())
        .invoke_handler(tauri::generate_handler![
            open_logs_dir,
            vault::create_vault,
            vault::open_vault,
            vault::clear_recovery,
            vault::close_vault,
            vault::get_vault,
            vault::list_nodes,
            vault::list_node_ids,
            vault::read_node,
            vault::apply_ops,
            vault::read_graph,
            vault::read_journal,
            vault::backlinks,
            vault::search_vault,
            vault::search_blocks,
            vault::reindex_vault,
            vault::list_snapshots,
            vault::snapshot_now,
            vault::restore_snapshot,
            vault::purge_deleted,
            vault::vault_root,
            vault::export_markdown,
            vault::read_text_file,
            vault::read_yjs,
            vault::write_yjs,
            sync::sync_identity,
            sync::sync_append,
            sync::sync_push,
            sync::sync_pull,
            sync::sync_ack,
            sync::sync_status,
            sync::sync_compact,
            sync::sync_reset,
            sync::sync_join,
            sync::sync_blob_put,
            sync::sync_blob_get,
        ])
        .setup(|app| {
            let mut targets = vec![tauri_plugin_log::Target::new(
                tauri_plugin_log::TargetKind::LogDir {
                    file_name: Some("maru".into()),
                },
            )];

            if cfg!(debug_assertions) {
                targets.push(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Stdout,
                ));
            }

            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(if cfg!(debug_assertions) {
                        log::LevelFilter::Debug
                    } else {
                        log::LevelFilter::Info
                    })
                    .targets(targets)
                    .max_file_size(5_000_000)
                    .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
                    .build(),
            )?;

            log::info!("Maru {} started", env!("CARGO_PKG_VERSION"));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
