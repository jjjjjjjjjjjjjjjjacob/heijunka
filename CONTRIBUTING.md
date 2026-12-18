# Contributing to heijunka

Thank you for contributing to `heijunka`.

## Development setup

Requirements: [Bun](https://bun.sh) 1.4+ on macOS or Linux.

```bash
git clone https://github.com/jjjjjjjjjjjjjjjjacob/heijunka.git
cd heijunka
bun install
bun run check        # typecheck + full test suite
```

All automated tests run against the built-in model-free `fake` harness (`src/adapters/fake/`) inside temporary `HEIJUNKA_HOME` / `HEIJUNKA_STATE_HOME` / `HEIJUNKA_CONFIG_HOME` directories, so `bun run check` never spends model tokens or touches your `~/.config/heijunka` or `~/.local/state/heijunka` files.

### Working on the docs site (`site/`)

```bash
cd site
bun install
bunx tsc --noEmit
bun run build
```

If you edit FAQ or comparison data in `site/src/app/docs/faq/questions.ts` or `site/src/app/docs/compare/fit.ts`, regenerate the Markdown twins before committing:

```bash
cd site
bun scripts/gen-twins.ts .
```

## Pull request guidelines

- **Open an issue first** for larger architecture changes or new built-in harness adapters so we can align on the contract before you write code.
- **Keep diffs focused.** One problem or feature per pull request.
- **Add or update tests** covering behavioral changes and bug fixes.
- **Run `bun run check`** (and `cd site && bun run build` when touching `site/`) before opening the PR.
- **Never commit secrets, personal machine paths, private hostnames, or local `.db` files.**
- **Review policy:** `main` is protected by required CI checks (`check`, `linux-binary`, `site`) and `CODEOWNERS` approval. First-time and external contributor workflows require maintainer approval before CI runs.

## Code style & architecture notes

- Follow existing TypeScript/Bun conventions in `src/` and `test/`.
- Keep `heijunka` headless and local-first: no mandatory daemon, no cloud control plane, and explicit loud refusals (`exit 75` for temporary lack of room, `exit 69` when a command could not start).
- Agent-to-agent instructions, role prompts, and skill prose follow [ASD-STE100](skills/ste100/SKILL.md) (short sentences, active voice, one verb per action).

## Security issues

Please do **not** report security vulnerabilities in public issues or pull requests. See [SECURITY.md](SECURITY.md) to report privately via GitHub Security Advisories.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
