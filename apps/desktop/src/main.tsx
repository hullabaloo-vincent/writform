import React from "react";
import ReactDOM from "react-dom/client";

import { canvasApp } from "./apps/canvas";
import { chatApp } from "./apps/chat";
import { docsApp } from "./apps/docs";
import { documentsApp } from "./apps/documents";
import { friendsApp } from "./apps/friends";
import { homeApp } from "./apps/home";
import { notesApp } from "./apps/notes";
import { pluginManagerApp } from "./apps/pluginmanager";
import { settingsApp } from "./apps/settings";
import { sessionsApp } from "./apps/sessions";
import { installKeyboardInset } from "./lib/keyboardInset";
import { installNotifications } from "./lib/notifications";
import { installResync, registerApp } from "./platform";
import { installLifecycle } from "./platform/lifecycle";
import { loadEnabledPlugins } from "./platform/pluginHost";
import "./lib/theme";
import { Root } from "./Root";
import "./book/fonts/fonts.css";
import "./styles.css";

// Core apps register here, in dock order. Third-party plugins load through
// the plugin runtime (Phase 6) onto the same registry.
// Home is first: the app opens on your own work, not on a server's chat.
registerApp(homeApp);
registerApp(chatApp);
registerApp(sessionsApp);
registerApp(documentsApp);
registerApp(canvasApp);
registerApp(friendsApp);
registerApp(notesApp);
registerApp(pluginManagerApp);
registerApp(docsApp);
registerApp(settingsApp);

// Third-party plugins join the same registry after user-granted consent.
void loadEnabledPlugins();

// After a socket outage, stores re-fetch what they're showing.
installResync();

// Backgrounding / closing / quitting pushes unsent document edits out first.
installLifecycle();

// OS notifications for DMs, mentions, sessions, and friend activity.
installNotifications();

// Native iOS/Android shell: keep the composer above the on-screen keyboard.
installKeyboardInset();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
