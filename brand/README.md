# Runlist identity

A white card passes a task to the next session. Use the arrow and stacked
cards on cobalt for the application, profile images and documentation.
Use the outlined lowercase wordmark on light backgrounds.

- `identity.json` supplies the public name, description, URL and install command.
  Its schema version covers the five public assets, including both SVG files.
- `tokens.json` defines the cobalt field, ruled paper and terminal palette.
  Use Atkinson Hyperlegible Next for headings and Hyperlegible Mono for commands.
  The brighter signature blue is for use against black.
- `motion.json` defines the handoff timing in milliseconds and card tilt.
  Keep the task legible during the transfer. For reduced motion, show the
  settled card with its next action highlighted.

The desktop app uses `icon.svg` directly as the source for the checked-in
Tauri icons. From the repository root, install the locked desktop dependencies
with `npm ci --prefix desktop` and run `npm run icons --prefix desktop`.
Review and commit the generated files with any change to the symbol.
Consumers can import the five public assets from a reviewed commit.
