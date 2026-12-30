import { spawn } from "node:child_process";
import { constants } from "node:os";

const usage = `heijunka cloud connect [PROJECT_ID] [--label NAME] [--port N] [--details] [--capacity] [--new-source] [--once]
heijunka cloud status [PROJECT_ID]
heijunka cloud disconnect PROJECT_ID SOURCE_ID

Install a Scratchi CLI with Heijunka sync on PATH and sign in with scratchi login --url ORIGIN.
Connect runs in the foreground from a Git checkout. A bound checkout supplies the default project.
Use --details to share model names, task titles and update excerpts. Use --capacity to share host capacity.
Press Ctrl-C to stop sharing and keep the last frame. Disconnect permanently forgets one source.
`;

export async function cloudCommand(argv: string[]): Promise<number> {
  const [action, ...rest] = argv;
  if (!action || ["help", "-h", "--help"].includes(action) || rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(usage);
    return 0;
  }
  if (!["connect", "status", "disconnect"].includes(action)) {
    process.stderr.write(usage);
    return 2;
  }
  const child = spawn("scratchi", ["heijunka", action, ...rest], { stdio: "inherit", shell: false });
  const interrupt = () => { child.kill("SIGINT"); };
  const terminate = () => { child.kill("SIGTERM"); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    return await new Promise<number>(resolve => {
      child.once("error", (err: NodeJS.ErrnoException) => {
        process.stderr.write(err.code === "ENOENT"
          ? "heijunka cloud requires the Scratchi CLI on PATH. Install a version with Heijunka sync.\n"
          : `Cannot start scratchi: ${err.message}\n`);
        resolve(1);
      });
      child.once("close", (code, signal) => resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)));
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}
