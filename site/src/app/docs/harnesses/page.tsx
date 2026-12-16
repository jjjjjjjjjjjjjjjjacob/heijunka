import type { Metadata } from "next";
import { CodeBlock } from "@/components/code-block";
import { A, C, DocHeader, H2, H3, Note, OL, P, Pager, Table, UL } from "@/components/prose";
import { pageFor } from "@/lib/docs-nav";
import { SITE } from "@/lib/site";

const HREF = "/docs/harnesses";

export const metadata: Metadata = {
  title: "Harnesses",
  description: pageFor(HREF).summary,
  alternates: { canonical: HREF },
};

export default function Harnesses() {
  return (
    <article>
      <DocHeader href={HREF} />

      <H2 id="adapters">Built-in adapters</H2>
      <P>
        Each adapter detects its CLI on PATH, probes a model with a one-line prompt, runs headless, and records the session id so the next turn resumes it.
        Every run writes its exact command, stdout and stderr to its run directory.
      </P>
      <Table
        caption="Built-in harness adapters"
        head={["Harness", "Headless run", "Resume", "Session id"]}
        rows={[
          [
            <>
              Claude Code <C key="c">claude</C>
            </>,
            <C key="r">claude -p --output-format json</C>,
            <C key="s">--resume</C>,
            <>
              Assigned up front with <C key="i">--session-id</C>
            </>,
          ],
          [
            <>
              Codex <C key="c">codex</C>
            </>,
            <C key="r">codex exec --json</C>,
            <C key="s">codex exec resume</C>,
            <>
              The <C key="i">thread.started</C> event
            </>,
          ],
          [
            <>
              Antigravity <C key="c">agy</C>
            </>,
            <C key="r">agy -p --output-format json --mode auto|plan</C>,
            <C key="s">--resume</C>,
            <>
              <C key="i">conversation_id</C> in the JSON result
            </>,
          ],
          [
            <>
              OpenCode <C key="c">opencode</C>
            </>,
            <C key="r">opencode run --format json</C>,
            <C key="s">--session</C>,
            <>
              <C key="i">sessionID</C> in the NDJSON stream
            </>,
          ],
          [
            <>
              Pi <C key="c">pi</C>
            </>,
            <C key="r">pi -p --mode json</C>,
            <C key="s">--session</C>,
            <>
              <C key="i">sessionId</C> in the NDJSON stream
            </>,
          ],
        ]}
      />
      <H3>Sandbox mapping</H3>
      <P>A role names one of three sandboxes. Each adapter maps it to its own flags.</P>
      <Table
        caption="Role sandbox to harness flags"
        head={["Role sandbox", "Codex", "Antigravity"]}
        rows={[
          [<C key="a">read-only</C>, <C key="b">-s read-only</C>, <C key="c">--mode plan --sandbox</C>],
          [<C key="a">write</C>, <C key="b">-s workspace-write</C>, <C key="c">--mode auto</C>],
          [<C key="a">yolo</C>, <C key="b">--dangerously-bypass-approvals-and-sandbox</C>, <C key="c">--dangerously-skip-permissions</C>],
        ]}
      />
      <UL>
        <li>
          Claude Code gets the system prompt through <C>--append-system-prompt-file</C> and heijunka&apos;s MCP server through <C>--mcp-config</C>.
        </li>
        <li>
          Codex gets heijunka&apos;s MCP server through <C>-c</C> overrides, so nothing in <C>~/.codex</C> changes. Its sandbox blocks writes to heijunka&apos;s
          state, so agents there send mail through MCP tools, which Codex runs outside the sandbox.
        </li>
        <li>
          Pi gets the system prompt through <C>--append-system-prompt</C> and the effort as a model suffix (<C>model:high</C>).
        </li>
        <li>Claude Code and Codex can also run pinned, as long-lived sessions. Codex sessions take injected turns.</li>
      </UL>

      <H2 id="custom">Custom CLI adapters</H2>
      <P>
        Any command-line agent can join the floor. Declare it under <C>adapters</C> in <C>policy.yaml</C>. Its key becomes a harness id that roles, profiles and{" "}
        <C>heijunka chat --harness</C> accept.
      </P>
      <CodeBlock
        className="mt-5"
        title="~/.config/heijunka/policy.yaml"
        code={`adapters:
  my-agent:
    command: my-agent-cli         # on PATH, or an absolute path
    args: ["run"]
    chat_args: ["chat"]           # optional: for heijunka chat
    prompt_mode: stdin            # stdin | arg
    system_prompt_flag: "--system-file"
    system_prompt_mode: file      # file | text
    model_flag: "--model"
    effort_flag: "--effort"
    resume_flag: "--session"
    output_format: jsonl          # text | json | jsonl
    result_field: result          # dotted paths work: data.text
    session_id_field: session_id
    version_args: ["--version"]
    env:
      MY_AGENT_TELEMETRY: "0"`}
      />
      <Table
        caption="CustomAdapterSchema fields"
        head={["Field", "Default", "Meaning"]}
        rows={[
          [<C key="1">command</C>, "required", "The executable."],
          [<C key="2">args</C>, <C key="2d">[]</C>, "Arguments before the model, effort, resume and prompt flags."],
          [<C key="3">chat_args</C>, "—", <>Arguments for an interactive <C key="x">heijunka chat</C> session.</>],
          [<C key="4">prompt_mode</C>, <C key="4d">stdin</C>, <>Send the prompt on stdin, or as a trailing argument (<C key="y">arg</C>).</>],
          [<C key="5">system_prompt_flag</C>, "—", "The flag for the system prompt. Without it, heijunka puts the system prompt in front of the prompt."],
          [<C key="6">system_prompt_mode</C>, <C key="6d">file</C>, "Pass that flag a file path, or the text itself."],
          [<C key="7">model_flag · effort_flag</C>, "—", "Flags for the model id and the reasoning effort."],
          [<C key="8">resume_flag</C>, "—", "The flag that resumes a saved session id. Without it, the adapter cannot resume."],
          [<C key="9">output_format</C>, <C key="9d">text</C>, <>How to read stdout. With <C key="z">jsonl</C>, every line is read and results join.</>],
          [<C key="10">result_field · session_id_field</C>, <C key="10d">result · session_id</C>, "Where the answer and the session id are in JSON output."],
          [<C key="11">version_args</C>, <C key="11d">[&quot;--version&quot;]</C>, "How detection checks the CLI."],
          [<C key="12">env</C>, <C key="12d">{"{}"}</C>, "Extra environment for every run."],
        ]}
      />
      <Note>
        The schema is strict: an unknown key fails config validation. <C>heijunka doctor --probe</C> detects the adapter and asks its model for one word.
      </Note>

      <H2 id="pstack">pstack and /orchestrate</H2>
      <P>
        <C>/orchestrate</C> is the one skill you invoke. It loads poteto-mode from{" "}
        <A href={SITE.pstack}>pstack</A>, Lauren Tan&apos;s (@poteto) engineering playbooks in <C>cursor/plugins</C>, when pstack is installed. Then it picks a
        depth:
      </P>
      <UL>
        <li>A focused task (a contained edit, a single bug, a quick investigation) runs in the session, under the matching poteto-mode playbook.</li>
        <li>
          A multi-role, cross-provider or multi-machine goal runs <C>heijunka orchestrate --bind</C> and splits into contracted tasks that heijunka places on
          hosts with room.
        </li>
      </UL>
      <CodeBlock
        className="mt-5"
        title="terminal"
        code={`heijunka pstack install           # show the steps
heijunka pstack install --yes     # run them
heijunka pstack status            # clone, plugin and skills state
heijunka pstack sync              # rewrite the model sheets from policy`}
      />
      <OL>
        <li>
          Sparse-clone the reviewed pin of <C>https://github.com/cursor/plugins</C> (pstack v0.15.51) into heijunka&apos;s state directory. Set{" "}
          <C>pstack.repo</C> and <C>pstack.ref</C> in policy to use another.
        </li>
        <li>
          In Claude Code, add the pinned <C>cursor-plugins</C> marketplace and install the official <C>pstack@cursor-plugins</C> plugin.
        </li>
        <li>
          For Codex, Antigravity, OpenCode and Pi, pair the upstream <C>pstack/skills/</C> with a short adapter doc that maps pstack&apos;s tools to that
          runtime.
        </li>
        <li>
          Write a <C>pstack-models.md</C> sheet per runtime from your heijunka model policy, and set <C>pstack.enabled: true</C>.
        </li>
      </OL>
      <P>heijunka never depends on pstack. Without it, /orchestrate keeps the same discipline and says once how to add it.</P>

      <H2 id="mail">Cross-provider mail</H2>
      <P>
        Agents on different harnesses talk through one SQLite store. <C>heijunka mcp</C> is a stdio MCP server with mail, task, program and placement tools.
        Hooks at turn boundaries (<C>SessionStart</C>, <C>UserPromptSubmit</C>, <C>PostToolUse</C>, <C>Stop</C>) deliver new mail into a running session. A
        message to an idle instance wakes it in a detached run.
      </P>
      <CodeBlock
        className="mt-5"
        title="terminal"
        code={`heijunka send reviewer "Check the retry change on branch task/retry."
heijunka inbox
heijunka reply <message-id> "Done. Tests pass."
heijunka thread <id>`}
      />
      <UL>
        <li>
          Addresses: <C>&lt;role&gt;</C>, <C>&lt;role&gt;@&lt;project&gt;[#n]</C>, an instance id, <C>user</C>, or <C>auto</C> to let the router pick.
        </li>
        <li>
          Loops are bounded: 12 hops per thread and a spawn depth of 3. An overflow escalates to you instead of spinning.
        </li>
        <li>
          Agent mail follows ASD-STE100 Simplified Technical English, and heijunka lints it (<C>messaging.ste</C>: warn, block or off).
        </li>
        <li>
          Plugins for hand-started sessions: <C>plugins/claude-heijunka</C> and <C>plugins/codex-heijunka</C>. heijunka shows a diff and asks before it installs
          anything in <C>~/.claude</C> or <C>~/.codex</C>.
        </li>
      </UL>

      <H2 id="memory">Three memory layers</H2>
      <Table
        caption="Memory layers"
        head={["Layer", "Location", "Who writes"]}
        rows={[
          ["role", <C key="1">~/.config/heijunka/memory/roles/&lt;role&gt;/</C>, "Proposals; only you approve"],
          ["project", <C key="2">&lt;repo&gt;/.agents/heijunka/memory/</C>, "Proposals; the orchestrator or you approve"],
          ["role × project", <C key="3">~/.config/heijunka/memory/projects/&lt;key&gt;/roles/&lt;role&gt;/</C>, "The agent, directly"],
        ]}
      />
      <P>
        Each layer is Markdown files with a <C>MEMORY.md</C> index. The project layer lives in the repository, so it travels with the code. Entries are written
        in STE and linted like mail.
      </P>

      <H2 id="contracts">Verified task contracts</H2>
      <P>A task is a contract. It names an owner role, a brief, a completion condition that anyone can check, and the evidence that proves it.</P>
      <CodeBlock
        className="mt-5"
        title="terminal"
        code={`heijunka send backend --task \\
  --done-when "bun test passes on a clean tree" \\
  --evidence test-output,diff \\
  --worktree \\
  "Add retry with backoff to the webhook sender"

heijunka task ls
heijunka verify <task> --verdict pass "Tests pass; diff matches the brief."`}
      />
      <UL>
        <li>
          Evidence kinds: <C>test-output</C>, <C>screenshot</C>, <C>diff</C>, <C>command-log</C>, <C>url</C>.
        </li>
        <li>A write task runs in its own git worktree. heijunka never switches the branch of a shared checkout.</li>
        <li>
          A write task closes only after an independent verifier passes it: a fresh reviewer, never the owner, on the other harness when it can. A new commit
          after a pass needs a new verdict.
        </li>
        <li>
          States: <C>open</C> → <C>in_progress</C> → <C>awaiting_verification</C> → <C>closed</C>. A fail goes back to work. Three fails escalate.
        </li>
        <li>
          With hosts in the policy, <C>--host auto</C> (the default for tasks) places the task on the host with the most headroom. Pass <C>--needs</C> for{" "}
          <C>xcode</C>, <C>docker</C> or <C>android</C>.
        </li>
      </UL>

      <Pager href={HREF} />
    </article>
  );
}
