import { defaultEveAuth, eveChannel } from "eve/channels/eve";
import { localDev, none, vercelOidc } from "eve/channels/auth";

import { chatTitleFrom } from "../lib/chat-title";

export default eveChannel({
  auth: [
    // Lets the eve TUI and your Vercel deployments reach the deployed agent.
    vercelOidc(),
    // Open on localhost for `eve dev` and the REPL; ignored in production.
    localDev(),
    // Public demo: anyone can call the agent in production.
    none(),
  ],
  // `title` names the workflow run when this message creates the session. It is an input to eve,
  // not something to read back: the history list is written by agent/hooks/chat-session.ts.
  onMessage(ctx, message) {
    return { auth: defaultEveAuth(ctx), title: chatTitleFrom(message) || undefined };
  },
});
