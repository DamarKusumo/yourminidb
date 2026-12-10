mod backup;
mod commands;
mod db;
#[cfg(test)]
mod e2e;
mod import;
mod state;
mod write;

use state::*;

/// Register app state the same way for production and tests.
/// Commands take `State<'_, SharedState>` (= `Arc<AppState>`), not `AppState`.
pub fn init_app_state<R: tauri::Runtime>(app: &mut tauri::App<R>) {
    use tauri::Manager;
    let dir = app
        .path()
        .app_config_dir()
        .ok()
        .or_else(|| app.path().app_data_dir().ok());

    let (connections, settings) = match &dir {
        Some(d) => {
            let disk = state::load_disk_config(d);
            (disk.connections, disk.settings)
        }
        None => (vec![], Settings::default()),
    };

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

    app.manage(SharedState::new(AppState {
        manager: tokio::sync::RwLock::new(manager),
        jobs: Default::default(),
        settings: tokio::sync::RwLock::new(settings),
        config_dir: tokio::sync::RwLock::new(dir),
    }));
}

pub fn command_handler<R: tauri::Runtime>() -> tauri::Builder<R> {
    tauri::Builder::<R>::new()
        .plugin(tauri_plugin_wdio::init())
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
        commands::get_database_properties,
        commands::get_schema_properties,
        commands::query_table_data,
        commands::write_rows,
        commands::get_settings,
        commands::save_settings,
        commands::detect_cli_tools,
        commands::preview_backup_command,
        commands::start_backup_restore_job,
        commands::cancel_backup_restore_job,
        commands::start_import_csv,
        commands::peek_csv,
    ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    command_handler::<tauri::Wry>()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            init_app_state(app);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
