import React from "react";
import ReactDOM from "react-dom/client";
// WDIO test plugin: defines window.wdioTauri for UI e2e (inert outside tests).
import "@wdio/tauri-plugin";
import App from "./App";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
