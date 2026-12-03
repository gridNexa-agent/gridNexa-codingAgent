/**
 * Files laid into an empty sandbox workspace for the first commit (provisionProject step 2).
 * Deliberately minimal: the agent chooses the stack, so the template must not impose one.
 */
export type TemplateFile = { path: string; content: string };

export const INITIAL_COMMIT_MESSAGE = "chore: initialize project";

export function templateFiles(title: string): TemplateFile[] {
  return [
    {
      path: "README.md",
      content: `# ${title}\n\nManaged by GridNexa Coding Agent.\n`,
    },
    {
      path: ".gitignore",
      content: ["node_modules/", "dist/", ".next/", ".env", ".env.*", ".eve/", ".eve-code/", ".DS_Store", ""].join("\n"),
    },
  ];
}
