# Publishing

Publish copies content from an editing source to one or more destinations and renders it for those targets. Saving in the admin changes the active editing target; it does not publish to the other targets. To create your first site and publish to staging, follow [Getting started](./getting-started.md).

Publishing a page or fragment copies its own files, including translations and ordinary subfolders. Nested pages and fragments are separate items: publishing `pages/about` does not copy `pages/about/team` when that folder has its own manifest. Select the nested item too when you want to publish it.

A publish uses the content as it was when the publish started: the audit, the history record, the copied manifests and the rendered pages all come from that one copy. A save made while a publish runs goes out with the next publish, and until then the item shows as an unpublished change.

If an image or file a page uses is replaced, renamed or deleted while a publish runs, that page (and, on a `static` destination, any page that includes a fragment using it) isn't published this time: the destination keeps its previous version, and the result names the page and the asset. Everything else in the publish goes ahead. Publish again to send it.

Configure storage, target `type`, environments and history in [Targets](./targets.md). For putting the site online, see [Cloudflare](./cloudflare.md) or [Self-hosted](./self-hosted.md).

## Publish from the admin

1. Open **Publish** in the top bar, or click a target's sync chip.
2. Check **From**. It defaults to the active target when that target is editable, otherwise the first editable target. When several targets are editable, choose the source in the dropdown. This lets you promote content from staging without making it the active target.
3. Select one or more destinations under **To**. The selected source is not a destination. A target marked read-only can still receive a publish: read-only prevents editing there, not publishing into it.
4. Review **Items**. The list combines differences across the selected destinations, showing added, modified and destination-only items, with each destination's state. Added and modified items start selected; destination-only items are listed but never selected. Use the checkboxes or **Select all** / **Select none** to choose what to publish.
5. Click **Publish**. If a selected destination has `environment: 'production'`, the panel warns that live content will change and asks **Yes, publish to ...** before proceeding.
6. Watch progress and check the result for each destination. Successful results show the copied-file count; failures show an error. A success on one destination does not mean every destination succeeded. Once the publish has started, closing the tab or losing the connection doesn't stop it: every destination is still published and recorded in the audit log, but the panel can't show the results, so check the sync chips or History.

With four or more configured targets, destinations are grouped by environment; a group checkbox selects its members. A sync chip opens the panel with that destination selected, but still review the source and items before publishing.

Items that exist only on a destination count toward its sync status, and publishing cannot remove them yet ([#1094](https://github.com/gazetta-studio/gazetta-studio/issues/1094)). The panel lists them with a "−" marker but no checkbox, and neither the default selection nor **Select all** includes them, so a publish never sends them. Their deleted label is not a promise that publishing deletes them.

### Production confirmation and validation

The extra confirmation depends on the destination's `environment`, not its name. Changing the item or destination selection clears a pending confirmation. Read the destination names before confirming.

The publish flow also reports template or validation errors. If a publish is blocked, read the panel's errors and fix the content or template before retrying. The server checks publish validation too; a client-side selection is not a guarantee that the write will succeed.

For each selected page or fragment, the publish audit follows publishing's locale
selection. Bare items include translations enabled for the destination target;
explicit `:locale` suffixes are case-insensitive. Checks use the manifest actually
rendered, including existing fallback behavior when the requested translation is
absent, and findings identify that manifest (for example, `pages/about/page.fr.json`).
The server repeats the audit before writing to any destination, and refuses the
publish when it finds an error; `publishAudit.strict` turns warnings into errors.

### Targets that require approval

A target with `requiresPublishApproval: true` isn't published to directly. Publishing to it from the admin, or through `POST /api/v1/publish`, creates a publish request for each page and fragment instead (a page with its translations is one request), and nothing on the target changes. The result for that target says `outcome: "requested"` and lists the `requestIds`. Other targets in the same publish go out as usual. Requesting needs the `publish:request` capability, which editors have, not `publish:production` ([Auth](./auth.md#per-route-capability-matrix)). Approving requests comes in a later release; until then, a request stays pending.

`gazetta publish` refuses such a target with "`<target>` requires publish approval — request it from the admin." and exits with code 1, without writing anything: a command-line run has no signed-in user to make the request.

## Publish from the CLI

Run these commands from a project with a configured site. Name the destination explicitly, especially in scripts:

```bash
npx gazetta publish staging
npx gazetta publish production
```

The source is the first editable target in declaration order. Unlike the admin panel, this CLI command does not offer a source dropdown. For a project with several sites, include the site directory:

```bash
npx gazetta publish staging sites/main
```

There is no default destination when several targets are configured. Without a target argument, an interactive run asks you to choose a destination other than the editing source; in CI it stops and asks you to specify one. A site with a single target cannot publish because that target is the editing source. Add another target first. Naming the editing source as the destination is also refused, in both the CLI and the admin.

Publish pre-renders pages and uploads content to storage. Its output follows the destination's [`type`](./targets.md#type): `dynamic` pages keep ESI placeholders assembled by a worker or `gazetta serve` at request time; `static` pages are assembled at publish time. For missing routes, see [Custom 404 page](./pages-and-fragments.md#custom-404-page).

`npx gazetta build` writes the production admin UI and custom editors/fields to `dist/admin/`; only `gazetta admin` needs that output, and it is not a content publish.

`npx gazetta deploy production` runs the target's deploy adapter; see [Deploy](./deploy.md) for its contract and platform guides. For a Cloudflare worker, deploy bundles the installed Gazetta and embeds the target's languages, `siteUrl` and bucket, so deploy again after upgrading Gazetta or changing any of those.

### After upgrading

When an upgrade changes what publish writes for unchanged content, every page and fragment shows as changed. Publish everything to each target once, from the CLI or by selecting every item in the panel: a publish of only some items leaves the others' old HTML live. Releases with Markdown and rich-text sanitizing are such an upgrade: until the next full publish, a target keeps serving those fields unsanitized.

## Sync chips and unpublished-change dots

These are two different comparisons:

- **Top-bar sync chips** show each non-active target relative to the active target. A chip shows **N behind** (the changed-item count), **in sync** or **not yet published**. The count includes added, modified and destination-only items. Clicking a target chip opens Publish with that destination selected. With four or more targets, environment groups can collapse several chips; expand a group to choose a member.
- **Amber dots in the site tree** mark pages and fragments with unpublished changes against one automatically chosen target. The admin tries targets by environment: production, then staging, then local. It skips targets never published to when a previously published comparison is available. If every comparison is a first publish, items show the not-yet-published state instead. Hover a dot to see the comparison target.

An item counts as changed when its content, its template, a fragment it includes or an asset it shows changes: editing an image's alt text or focal point, or adding a language version of it, marks the pages and fragments that use the image, as an edit to their own content would.

A dot disappears when that item matches the chosen target. Comparisons refresh after saves and publishes. The dots are not separate counts for every destination, so use the chips or Publish panel to inspect a particular target.

## History, undo and rollback

History belongs to a target and is recorded only when history is enabled there. A save records a revision on the target it writes to; a publish records a revision on its destination. Publishing does not replace the editing source's history with the destination's history.

History, undo and retention ignore files such as `notes.json` in `.gazetta/history/revisions/` whose names do not match a revision ID.

To inspect a target in the admin, switch to it with the active-target control, open that control's menu and choose **View history**. The History panel lists revisions with their operation, time, source for publishes, message and affected items. **Restore** returns to a chosen revision's snapshot; the current revision's button is disabled.

An **Undo** action after a save or in a successful publish result restores the revision before the target's latest write. In a multi-destination publish, each result has its own Undo button. If another write has happened since the publish, Undo concerns that latest write, not a permanently pinned publish revision. Use History to choose a particular earlier state.

### Destination undo does not change served pages yet

**On a publish destination today, Undo and Restore bring back the content manifests but do not re-render the published output. Visitors keep seeing the same rendered pages.** Do not use destination undo as a way to take a visible publish back. Re-rendering and related publish-undo behavior are tracked in [#1092](https://github.com/gazetta-studio/gazetta-studio/issues/1092); that planned behavior is not shipped here.

On the editing source, restoring manifests changes the content the admin reloads. Restores are forward-only: they add a new rollback revision rather than deleting history. Restoring to an older revision is also called rollback. After an undo or restore on the editing source, Site health checks the whole site again, so its list matches the restored content.

### History from the CLI

Name the target whose history you want:

```bash
npx gazetta history staging
npx gazetta undo staging
```

To restore a specific revision, copy its ID from `history` and run `npx gazetta rollback <revision-id> staging`, replacing `<revision-id>` with that real ID. Undo needs a previous revision; it fails when there is nothing earlier to restore. On production targets, CLI undo and rollback ask for confirmation; in CI they require `--yes` instead. These commands have the same destination-rendering limitation described above.

Not every target keeps history. Public-storage targets and targets with `history.enabled: false` do not; see [History settings](./targets.md#history) for retention and [Public storage](./targets.md#publicstorage) for the storage rules.
