import { readFileSync } from 'node:fs';
import path from 'node:path';
import { extractFirstHeading } from './extractors.mjs';
import { closeoutScaffold } from './section.mjs';
import { applyTemplateOverride, readTemplateStore } from './template-store.mjs';
import { asString, nowIso, warn } from './util.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// Closeout skeleton injected by `runlist archive --closeout-template` when the
// project's plan template has no closeout of its own. Loose bullet shape (not
// sub-headings) matches the freeform prose-and-bullets style of existing
// in-repo closeouts — agents replace bullets with prose when that flows
// better. The HTML comment is the agent-facing prompt.
export const CLOSEOUT_SKELETON = `## Closeout

<!-- Fill in below. Replace bullets with prose if that flows better. -->
- **Outcomes:**
- **Key commits:**
- **Deferrals:**
`;

function projectPlanBody(config) {
  const body = applyTemplateOverride('plan', { body: config.raw?.templates?.plan?.body }, config, pkg.version).body;
  return typeof body === 'function' ? body : null;
}

// The closeout to add to a plan that has none. Config templates are the
// project's own JavaScript, so call this only for a real write.
export function projectCloseout({ frontmatter, body, filePath }, config) {
  try {
    const render = projectPlanBody(config);
    if (!render) return CLOSEOUT_SKELETON;
    const title = asString(frontmatter.title) ?? extractFirstHeading(body) ?? path.basename(filePath, '.md');
    const rendered = render(title, {
      status: asString(frontmatter.status),
      title,
      today: nowIso(),
      bodyInput: null,
      validSurfaces: config.raw?.taxonomy?.surfaces ?? (config.validSurfaces ? [...config.validSurfaces] : null),
      validModules: config.raw?.taxonomy?.modules ?? (config.validModules ? [...config.validModules] : null),
    });
    if (typeof rendered !== 'string') throw new Error('its body did not return text');
    return closeoutScaffold(rendered) ?? CLOSEOUT_SKELETON;
  } catch (err) {
    warn(`Could not read the closeout in this project's plan template (${err.message}). Using the standard one.`);
    return CLOSEOUT_SKELETON;
  }
}

// What a dry run can say without running the project's template code.
export function describeCloseoutSource(config) {
  try {
    if (!projectPlanBody(config)) return null;
    if (readTemplateStore(config).data.templates.plan) return 'from the project\'s plan template, or the standard one if it has none';
    return 'from the project\'s plan template, or the standard one if it has none; template code is not run in a dry run';
  } catch { return null; }
}
