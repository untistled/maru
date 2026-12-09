mod sync;
mod vault;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(vault::VaultState::default())
        .invoke_handler(tauri::generate_handler![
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
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
