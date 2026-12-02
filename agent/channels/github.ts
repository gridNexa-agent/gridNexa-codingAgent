import { connectGitHubCredentials } from "@vercel/connect/eve";
import { githubChannel } from "eve/channels/github";

export default githubChannel({
  botName: "gridnexa-codingagent",
  credentials: connectGitHubCredentials("github/gridnexa-codingagent"),
});
