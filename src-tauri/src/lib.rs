mod backup;
mod commands;
mod db;
mod state;

use state::*;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            use tauri::Manager;
            let dir = app
                .path()
                .app_config_dir()
                .ok()
                .or_else(|| app.path().app_data_dir().ok());

            let (connections, settings) = match &dir {
                Some(d) => {
                    let disk = state::load_disk_config(d);
                    (
                        disk.connections,
                        disk.settings,
                    )
                }
                None => (vec![], Settings::default()),
            };

            // Hydrate passwords from keyring into memory.
            let mut configs = std::collections::HashMap::new();
            for mut c in connections {
                if let Some(pw) = state::load_password(&c.id) {
                    c.password = Some(pw);
                }
                configs.insert(c.id.clone(), c);
            }

            let manager = ConnectionManager {
                pools: Default::default(),
                configs,
            };

            app.manage(AppState {
                manager: tokio::sync::RwLock::new(manager),
                jobs: Default::default(),
                settings: tokio::sync::RwLock::new(settings),
                config_dir: tokio::sync::RwLock::new(dir),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_connections,
            commands::save_connection,
            commands::delete_connection,
            commands::test_connection,
            commands::connect,
            commands::disconnect,
            commands::is_connected,
            commands::list_databases,
            commands::list_schemas,
            commands::list_tables,
            commands::get_table_metadata,
            commands::query_table_data,
            commands::get_settings,
            commands::save_settings,
            commands::detect_cli_tools,
            commands::preview_backup_command,
            commands::start_backup_restore_job,
            commands::cancel_backup_restore_job,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
