# Ajour Connector - Azure DevOps

Ajour Connector - Azure DevOps syncs
Azure DevOps work items into the local backlog and supports estimate updates
through Ajour's connector plugin protocol. It implements the connector and code
host capabilities of Ajour's plugin API version 4.

The plugin runs in a sandboxed worker with no network, disk or Node access.
Every request goes through `ajour.http`, which Ajour's broker sends for it. The
broker builds the URL from the Organization URL the user saved, or from the
identities host it derives from it, and attaches the personal access token as
Basic credentials with an empty user, so the plugin never sees the token.

## Requirements

- Node.js 24
- Corepack with pnpm 10.7.0
- `just` (optional, but recommended)

## Development

The connector runs from its TypeScript source. Ajour imports `src/plugin.ts`
directly, so there is nothing to build.

```sh
just install
just test
just typecheck
just verify
```

`just typecheck` checks the source with the rules Node's type stripping sets,
and without Node's types, so `Buffer` or `process` in the source fails it.
`just verify` runs the tests and the type checks. From the repository root,
`just verify azure-devops` also imports the connector in plain Node, from only
the files it publishes.

Ajour's main process strips the types of each `.ts` file as it serves it to the
worker, so the source stays erasable TypeScript: `import type` for types,
relative imports with their `.ts` extension, and no import of a package at run
time. `tests/source-entrypoint.test.ts` imports `src/plugin.ts` with a frozen
`ajour` global and a stand-in for the broker, and fails on a Node built-in,
`Buffer`, `process`, `require`, a global `fetch`, an `Authorization` header, the
token's field name, or an identities address built in the plugin.

## The Ajour SDK

The tests use `createFakeAjour` from `@ajour/plugin-sdk`, which refuses what
Ajour's broker would: an endpoint, derived host, method or header that
`plugin.json` does not declare, and an endpoint whose access choice the
connection left off. The SDK is not on npm yet, so the packed package is
vendored in the repository's `vendor/ajour-plugin-sdk-0.3.0.tgz`, shared by
every plugin, and installed as a `file:../../vendor/...` dev dependency, for
types and tests only. Code the plugin runs, such as the reader of the
estimate fields by type, is copied into `src/` instead: `src/type-overrides.ts`
copies the SDK's `parseTypeOverrides`, and a test checks the copy against it. See `vendor/README.md` for the Ajour commit it was built
from and how to refresh it. Once the SDK is published, swap the `file:`
dependency for a version range and delete the root `vendor/`.

The connector is released through the repository's `ajour.json`. When you
change it, bump the version in `plugin.json` and `package.json`, and keep the
two the same. See [Releases](../../README.md#releases).

## Install in Ajour

Ajour lists the connector from the official plugin source. To try a local
change, run `just package azure-devops` from the repository root. Then in
Ajour open **Settings → Plugins**, choose **Install from file**, and select
`plugins/azure-devops/package/azure_devops-<version>.ajour-connector`.

The connector requires an Azure DevOps personal access token with the scopes
of the access choices the connection turns on. Ajour keeps the token in its
vault and never passes it to the plugin.

Until the release that switches every plugin to API 4
(les-cabochons/ajour#403), Ajour admits an API 4 package in development builds
only.

**Organization URL** is the organization itself, such as
`https://dev.azure.com/your-org` or `https://your-org.visualstudio.com`, or an
Azure DevOps Server collection, such as
`https://ado.contoso.com/tfs/DefaultCollection`. Ajour sends every request
through the saved address or a manifest-declared derived host. Existing cloud
project and repository URLs, including `visualstudio.com/DefaultCollection`
forms, remain accepted. The plugin derives the organization for API calls and
keeps the saved address for work item source IDs. Project URLs keep their
project query scope. No connection migration is needed. Mark an Azure DevOps
Server connection as on-premises when the server is on a private network or
uses `http`.

Azure DevOps Server needs release **2022.1 or later**. The plugin sends REST
`api-version` 7.1, which Azure DevOps Server has since 2022.1 (Microsoft's
[API and TFS version mapping](https://learn.microsoft.com/en-us/rest/api/azure/devops/?view=azure-devops-rest-7.2#api-and-tfs-version-mapping));
2022.0 has 7.0 and 2020 has 6.0. An older server refuses the version, and the
plugin says "This Azure DevOps Server is older than Ajour supports. Ajour
needs Azure DevOps Server 2022.1 or later." instead of the server's message.

### Access

Each connection chooses what it may do. Ajour shows the choices with the token
scope each needs, refuses an operation whose choice is off before the plugin
runs, and its broker refuses a request to an endpoint whose choice is off. The
ids are the ones Ajour gave this plugin on API 3, so a connection keeps its
choices. Review pull requests came in 2.6.0 and Create work items in 2.31.0:
an update to either asks for consent once, and each starts off on every
connection.

| Choice                                | Token scope                                        | Unlocks                                                                                                                     |
| ------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Read the backlog (always on)          | Work Items (Read)                                  | Sync, WIQL queries and batch reads, comments, descriptions, the item's and the project's people                             |
| Edit work items                       | Work Items (Read & write)                          | Estimate uploads (`pushEstimates`), settle, title and description writes, posting, editing and deleting comments, reactions |
| Pull requests                         | Code (Read), and Project and Team (Read) for teams | Pull request sync and Deck's reads: changes, conversation and checks                                                        |
| Review pull requests                  | Code (Read & write)                                | Deck's comments, reviews and votes, and the other pull request writes                                                       |
| Search people across the organisation | Identity (Read)                                    | Mention and assignee suggestions from the organization's identities, for a typed query                                      |
| Create work items                     | Work Items (Read & write)                          | Agents' creates through Ajour's MCP server (`createItem`): specs, backlog items and subitems                                |

A sync on a connection that can't edit work items still reads everything:
Ajour holds the estimates it would upload for the user to review, so the
plugin sends no change.

### What the plugin may call

`plugin.json` declares the endpoints below, with the `Accept` and
`Content-Type` request headers. Ajour shows them in the plugin's Access section,
and its broker refuses anything else. Paths are under the Organization URL;
`*` is one segment, such as a project or an id. Query strings, such as
`api-version`, are not part of a path. The plugin loads when needed
(`runtime.start`).

| Method        | Path                                                                                                           | Access                                |
| ------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| GET           | `/_apis/connectionData`                                                                                        | any                                   |
| POST          | `/_apis/wit/wiql`, `/*/_apis/wit/wiql`                                                                         | Read the backlog                      |
| POST          | `/_apis/wit/workitemsbatch`                                                                                    | Read the backlog                      |
| GET           | `/_apis/wit/fields`, `/_apis/wit/workitems`, `/_apis/wit/workitems/*`                                          | Read the backlog                      |
| GET           | `/*/_apis/wit/workitemtypes/*/states`, `/*/_apis/wit/workitemtypes/*/fields`                                   | Read the backlog                      |
| GET           | `/*/_apis/wit/workitemtypes`, `/_apis/wit/workitemicons/*` (as `image/svg+xml`)                                | Read the backlog                      |
| GET           | `/_apis/wit/workItems/*/updates`                                                                               | Read the backlog                      |
| GET           | `/*/_apis/wit/workItems/*/comments`, `/*/_apis/wit/workItems/*/comments/*`                                     | Read the backlog                      |
| PATCH         | `/_apis/wit/workitems/*` (as `application/json-patch+json`)                                                    | Edit work items                       |
| POST          | `/*/_apis/wit/workitems/*`, a create in a project (as `application/json-patch+json`)                           | Create work items                     |
| POST          | `/*/_apis/wit/workItems/*/comments`                                                                            | Edit work items                       |
| PATCH, DELETE | `/*/_apis/wit/workItems/*/comments/*`                                                                          | Edit work items                       |
| PUT, DELETE   | `/*/_apis/wit/workItems/*/comments/*/reactions/*`                                                              | Edit work items                       |
| GET           | `/_apis/git/repositories`, `/_apis/git/pullrequests`, `/*/_apis/git/pullrequests`, `/_apis/git/pullrequests/*` | Pull requests                         |
| GET           | `/*/_apis/git/repositories/*/pullRequests/*/threads`, `.../iterations`, `.../workitems`                        | Pull requests                         |
| GET           | `/*/_apis/git/repositories/*/pullRequests/*/iterations/*/changes`, for Deck                                    | Pull requests                         |
| GET           | `/*/_apis/git/repositories/*/items` (as `application/octet-stream`), for Deck                                  | Pull requests                         |
| GET           | `/*/_apis/policy/evaluations`, `/*/_apis/git/policy/configurations`, `/_apis/teams`                            | Pull requests                         |
| POST          | `/*/_apis/git/repositories/*/pullRequests/*/threads`                                                           | Review pull requests                  |
| PUT           | `/*/_apis/git/repositories/*/pullRequests/*/reviewers/*`                                                       | Review pull requests                  |
| POST          | `/*/_apis/git/repositories/*/pullRequests/*/threads/*/comments`                                                | Review pull requests                  |
| PATCH         | `/*/_apis/git/repositories/*/pullRequests/*/threads/*`                                                         | Review pull requests                  |
| PATCH         | `/*/_apis/git/repositories/*/pullRequests/*`, for the title, draft and merge                                   | Review pull requests                  |
| GET           | `/_apis/identities` on the `identities` host                                                                   | Search people across the organisation |

The `identities` host is derived from the Organization URL:
`vssps.dev.azure.com/{org}` for `dev.azure.com/{org}`,
`{org}.vssps.visualstudio.com` for `{org}.visualstudio.com`, and the collection
itself for Azure DevOps Server.

A rejected token answers 401, a 203 with the sign-in page, or a redirect to sign
in. The broker follows a redirect only within the organization's origin and to
an endpoint above, and hands any other back as it is without following it, so
the plugin still tells the user the token was rejected.

## Types, parents and subitems

A sync queries every work item type except the hidden and test ones
(les-cabochons/ajour#364): test cases, test plans and suites, shared steps
and parameters, and code review and feedback requests and responses. The
WIQL query leaves out each type in Azure DevOps' hidden types category and
in the test, code review and feedback categories, then the same types by
name. WIQL matches a category a server lacks to no type, without an error,
so the names cover a server whose categories don't hold them. A Feature, an
Epic or a custom type syncs like a Task. The query asks only for open
items: it leaves out the states Closed, Done and Removed, the Completed and
Removed states of Azure DevOps' processes, since WIQL has no documented way
to ask by state category. Done items come from their tracked ids. The query
returns at most 200 work items, the most recently changed first. When it
comes back full, the items Ajour tracks that it left out are asked for by
id, in the same scope, and those still open come too: a full query never
reads as a removal.

Each synced work item links to its parent, whatever its type, by the
parent's own source id, built from the parent's project. A parent the token
can't read leaves the link out. The parent and all the item's children,
through the hierarchy links, come as `contextItems` when they aren't synced
items themselves, whatever their type, state or owner, done ones included.
Each comes once, with its owner's display name and remaining estimate, and
no description. A parent links to its own parent only when the result holds
that one too. The done lookups and the estimate write-back read synced items
only, and a done item that is also a parent or child comes once, as a done
item, with its parent link. Children are read 200 to a batch, after the rest
of the sync.

The context never makes a sync fail. Ajour refuses a sync result over
8 MiB, so context items fill at most 2 MiB, and never take the result past
6 MiB: the parents first, then children until one doesn't fit. The plugin
reads no further children after that one. A child left out still opens from
its parent in Azure DevOps, and the plugin's log says how many were left
out. In a test with 200 synced items of 60 children each, with long titles,
a context item takes about 650 bytes, so about 3,100 fit.

With a process profile on, a spec's whole tree joins as synced items, not
context items: see [Spec trees](#spec-trees).

Synced items stay flat for an Ajour that reads the older fields: `depth` 0,
`selectable` true, done items included, and `childCount` 0. Titles, done
items' included, are cut to Ajour's 240 characters. An Ajour without source items ignores
`contextItems`.

## Settle support

Its connector capability lists the item's work item type states and can write state, priority, assignee, title, tags and blockers
in one update. Set the connection's priority field to enable priority writes.
Writing requires work-item read and write permissions.

Work item URLs must belong to the configured organization. Completed and
Removed categories count as done. Resolved remains open. Sync reports items
Ajour already tracks that reached a done category, even when the query no
longer returns them.

## Assignees

The manifest declares `assign`, so Ajour's settle dialog can hand an item to
someone else. Assignees go by `uniqueName`, the id `System.AssignedTo` takes,
such as `ana@contoso.com`. Mentions keep the identity id.

- Each sync sends a work item's assignee as `assignee`: the `uniqueName`, the
  name and, when the `uniqueName` is one, the email. An unassigned item sends
  none. `assignedTo` still carries the name.
- A full sync also sends the user as `viewerAssignee`, in the same id space:
  the token's account from `connectionData`
  (`authenticatedUser.properties.Account`). Ajour's process profiles tell the
  user's items from someone else's with it. The comment facts below use the
  same read. A changed-since check and a
  one-item refresh leave it out, and so does a sync whose `connectionData`
  read fails.
- `searchAssignees` asks the same sources as `searchItemPeople` (see
  [Comments](#comments)) and returns at most 20 people, skipping anyone
  without a `uniqueName`. An empty query gets the item's and the project's
  people, which needs only Work Items (Read). A typed query also searches the
  organization, which needs Identity (Read); without it, the search returns
  what the other sources found. Someone the identities service finds gets
  their account as `uniqueName`, or `DOMAIN\account` for a Windows account on
  Azure DevOps Server.
- `writeSettle` takes `assignee`. A `uniqueName` sets `System.AssignedTo` in
  the same update as the state and priority, and `null` clears it with an
  empty value, as Microsoft's "Reset an identity field" sample does. A settle
  that only reassigns is a valid write. Assigning needs Work Items (Read &
  write), as settle does.

## Titles

The manifest declares `title` with `write` (les-cabochons/ajour#1094), so an
agent's title edit in Ajour renames the work item. `writeSettle` takes
`title` and sets `System.Title` in the same update as the state, priority and
assignee. A settle that only renames is a valid write. Renaming needs Work
Items (Read & write), as settle does. Azure DevOps takes titles of up to 255
characters, more than the 240 Ajour writes, so the manifest gives no
`maxLength`.

## Tags

The manifest declares `labels`, so each sync sends a work item's
`System.Tags` as `labels`, open and done items alike (les-cabochons/ajour#1072).
The tags are split on `;` and trimmed, each kept once ignoring case, as Azure
DevOps compares them, and capped at 100. Tags have no color. An untagged item
sends an empty list. Reading tags needs only Work Items (Read).

It also declares `labels.write` (les-cabochons/ajour#1082), so a settle can
add and remove tags, as a process profile's hand-back does. `writeSettle`
takes `addLabels` and `removeLabels`. It reads the item's `System.Tags` and
revision, removes and adds the names ignoring case, keeps every other tag as
it was, and puts new tags last. The update carries the state, priority,
assignee and title too, and starts with a `test` of `/rev`, so it fails
rather than overwrite tags someone changed after the read: the settle then
fails with "The work item changed after Ajour read its tags. Settle again,
or turn off Hand back to the agent." Removing the last
tag writes an empty `System.Tags`. Tags already right write nothing. A name
with a `;` fails the settle, since Azure DevOps would split it into two
tags. Changing tags needs Work Items (Read & write), as settle does.

## Changed since

The manifest declares `changedSince`, so between full syncs Ajour can ask for
only the work items that changed (les-cabochons/ajour#1073): about every
minute while you watch the backlog, every 5 minutes while an agent works. The
plugin adds `[System.ChangedDate] >= '<time>'` to its WIQL query, with
`timePrecision=true` so the time counts to the second, and reads only the
items it returns: the comments, estimates and done states of the others, a
parent fetched only to show the hierarchy included, wait for the next full
sync, which still runs at the connection's interval. When more than 200
items changed, more than the query reads, the check fails rather than send
part of them, and Ajour runs a full sync next. Azure DevOps
answers a throttled request with `Retry-After` or `X-RateLimit-Delay`, and
Ajour then keeps the connection to its interval.

## Process profile

The plugin ships one process profile in `connector.processProfiles`
(les-cabochons/ajour#1090, Ajour's ADR 0035). It is data, never code: Ajour
reads the rules itself, and the profile is off until you turn it on in the
connection's **Process** section, where you can also turn it on for some
projects only, or copy and edit it.

**Feature → PBI → Task.** A Feature is the spec. Any child of it is a backlog
item, and the work items below those, such as Tasks, are subitems. The
triage tags the skills write on Tasks say who has a work item, first match
first:

1. a done or removed work item is with nobody, since the skills leave
   `ready-for-agent` on a Task after it is done;
2. tagged `ready-for-human`, it is with you;
3. tagged `ready-for-agent`, with an agent;
4. a Task assigned to you is with you;
5. a work item assigned to one of the connection's agent accounts is with an
   agent;
6. anything else is with nobody, so a backlog item without tags or assignee
   counts only its Tasks in "n need you".

Your agents usually work as you, so an agent's Task is assigned to you too:
the tags come before the assignee. Putting a work item with you assigns it to
you, tags it `ready-for-human` and removes `ready-for-agent`; with an agent
tags it `ready-for-agent`, removes `ready-for-human` and keeps the assignee;
with nobody removes both tags and unassigns it, or a Task assigned to you
would still be with you. Settle's hand-back is the agent change. The reason
you read in Needs you is the newest comment that starts with `Needs you:`.

Spec progress counts the Scrum process's states: New and Approved as not
started, In Progress and Committed as in progress, Done as done and Removed
as dropped, and also Resolved as in review and Closed as done. Any other
state, such as one your process adds, counts by its state category; copy the
profile to name it. When a Feature's state disagrees with its progress, the
one-click move offers the first of these states in the progress's bucket,
and only when the project has that state. Agents create a spec as a
Feature, its backlog items as Product Backlog Items and their subitems as
Tasks, with no tags until a With change adds them. The handoff prompts are
`/implement-spec {{item.url}}` for a spec and `/implement {{item.url}}` for a
backlog item.

## Spec trees

The manifest declares `specTrees` (les-cabochons/ajour#1077, Ajour's ADR
0036). With a process profile on, Ajour sends the spec rules of the profiles
on, per project, and a full sync also returns the whole tree of each spec in
scope as backlog items, whoever has its work items, at any depth and past the
query's 200. A spec is in scope when it is open, not a hidden type, and it is
one of your items, the spec of one of them (the nearest work item up its
parents that is a spec), or was created by you. Your items are the query's
items assigned to you. With "Open tasks across organization", whose query
returns anyone's open items, the plugin asks which of them are yours with the
scope's own search narrowed to you and to their ids
(`[System.AssignedTo] = @Me AND [System.Id] IN (...)`, 200 ids a query), and
only those bring a spec: someone else's item never does, or the most recently
changed items of the whole organization would bring their trees. A spec an
agent creates through Ajour's MCP server counts as yours, since the agent
writes with your token.

With "Open tasks across organization" the scope's own query, not the trees,
keeps the open work items Ajour tracks: once its 200 fill, it asks for the
tracked ones by id, as it did before spec trees. Turning the process profile
off stops new trees from joining, and the items already in stay while they
are open, as any other item of the scope does.

The plugin walks up the parents of your items through their hierarchy links,
at most 20 parents up, from the items the sync returns: an item past the
query's 200 that Ajour doesn't track yet brings its spec once it joins. It
then searches WIQL for the open work items you created
(`[System.CreatedBy] = @Me`): narrowed to the specs' types
(`[System.WorkItemType] IN`) and tags (`[System.Tags] CONTAINS`), joined with
OR, unless a rule is the top of a tree, which WIQL can't ask for. The search
leaves out the hidden and test types and the done states, as the sync query
does, and reads a page of 200 at a time by id (`[System.Id] > <last>`,
`ORDER BY [System.Id]`). It then reads each tree a level at a time, from the
hierarchy links of the level above: the children, 200 to a batch read, one
batch after another, with the same fields and links as the sync's own items.
A spec with 50 children and 450 grandchildren costs 4 batch reads per full
sync, each two requests (the fields, then the links), plus the search.
Rather than a WIQL `WorkItemLinks` query in recursive mode, which
answers the whole tree at once, the plugin reads by parent: it needs every
item's fields anyway, and a link query's filters on linked items and its
result limits behave differently from one server version to the next, while
batch reads are the same requests the sync already makes. A hidden type in a
tree stays out, with what is under it, and the spec's own parent, such as an
Epic, comes as a context item, never as a backlog item. Inside a tree the
plugin knows a hidden type by its English name only, since a type's category
would take another request per project: a hidden or test type that a
localized server names otherwise, which the sync query's category clauses
leave out, joins a tree. A done work item of a
tree comes only when Ajour already tracks it, so Ajour archives it as done;
done items are still read, to find the open ones under them.

Every tree comes whole or the sync fails, since Ajour reads a work item
missing from a full sync as one that left its tree, and archives it. A work
item that is gone or that the token can't read is left out, with what is
under it, as Azure DevOps answers it as missing; any other failed read fails
the sync, which applies nothing. So does a set of trees with more than 2,000
work items to return (open, or done and tracked) or more than 10,000 read,
done ones included; a result too large for Ajour; or a search for your specs
that finds more than 1,000 of your open work items. After a failed full sync
Ajour's last full sync time stays where it was, so every sync that comes due
is a full sync again, and the changed-since checks stop: until the trees fit,
or you turn the process profile off, the connection does not sync at all
(les-cabochons/ajour#1129 would let the plugin send what it could read, with
nothing archived).

Ajour also sends the work items an agent created on the connection through
its MCP server (`created`, les-cabochons/ajour#1091): the plugin reads those
it hasn't read yet, 200 to a batch read with the other context reads, and
each open one is the top of a tree whatever the rules say, while its
project's rules are on. So a backlog item an agent filed at the top of a
project, which nobody has yet and which no spec holds, stays in Backlog.

A changed-since check reads no tree: the trees refresh at the next full sync,
and a check never removes one. Nor does a sync of source ids, such as a
refresh or an upload of one item: it reads just those work items, whoever
has them, as it always has.

## Creating work items, for agents

The manifest declares `createItem` with `areaAndIteration`
(les-cabochons/ajour#1092), so an agent can create a work item through
Ajour's MCP server, with `create_spec` or `create_work_item`. Ajour asks for
it only while the connection's **Create work items** access choice is on, and
its broker refuses the create's endpoint without it. Ajour gives the
project, the title and Markdown description, the work item type and tags its
process profile creates the item with (Feature → PBI → Task creates a spec
as a Feature, an item as a Product Backlog Item and a subitem as a Task), the
assignee for a With change, the parent, and the area and iteration an agent
asked for.

A child goes in its parent's project, area path and iteration, which the
plugin reads from the parent first. A spec, or another item created at the
top of a project, goes in the project's root area with no iteration (the
project's root iteration). `area` and `iteration` replace either, written
whole (`Mercury\Payments`) or under the project (`Payments`, or
`Payments/Cards`). One request (`POST /{project}/_apis/wit/workitems/${type}`)
sets every field and the parent link (`System.LinkTypes.Hierarchy-Reverse`)
at once, so Azure DevOps makes all of it or none of it. On Azure DevOps
Services the description goes in the Markdown field format, as a description
Ajour writes to an item that already keeps Markdown; Azure DevOps Server keeps
descriptions as HTML, so there the plugin converts the Markdown to HTML, as it
does for a description written to an item without one. Tags that don't exist yet are added, as a settle
adds them. The plugin never deletes a work item. It needs Work Items (Read &
write).

A failed create says whether Azure DevOps may have made the item, by one
rule. It says Azure DevOps made nothing only when Azure DevOps itself refused
the create, with a 4xx and its own JSON error, which names a `typeKey`, a
`$id` with a `message`, or `customProperties.RuleValidationErrors`, or when the
plugin refused before sending it, such as for a parent it couldn't read. A
required field Ajour doesn't set is named, as `Custom.Risk` and Azure
DevOps's own rule message. Anything else may follow a create Azure DevOps
made: any error from Ajour's broker, whatever its code, a sign-in page or a
redirect, a 408 or a 5xx, a lost connection or a timeout, a 4xx without
Azure DevOps's own JSON error, such as a proxy's plain `message` or a bare
numeric `errorCode`, or an
answer that doesn't name the new work item. Then the error carries
`mayHaveStarted`, and Ajour tells the agent to look for it before creating
it again. The create asks the broker not to follow a redirect
(`redirect: "manual"`), so what a followed redirect answers is never read as
the create's answer. Once an answer names the new work item, the create
returns it whatever fails after: an answer that doesn't show the parent link
names the link as possibly missing, and one Ajour can't read all of, or
whose address is longer than the 400 characters Ajour keeps as a source id,
gives the item its address in the project the create asked for, and says so
in `missing`. With a parent, `parentLinked` says whether the answer shows the
parent link.

Blockers the create links (`blockedBy`, les-cabochons/ajour#1093) are checked
before the create, so one from another organization creates nothing, and
linked after it with `writeBlockers`, in one update, as a settle links them
(see Blocking links). A link Azure DevOps refuses (a 4xx other than 408
with its own error type) keeps the item and is named in `missing` as not
made. Any other failure of the update, or an answer that doesn't name the
item, names its links as unconfirmed. Links the item already has need no
update.
Neither touches `parentLinked`.

## Blocking links

The manifest declares `blockers` (les-cabochons/ajour#1080). While a process
profile is on, which is when Ajour sends spec rules, each open work item a
full sync or a refresh returns comes with `blockedBy`: the source ids of its
predecessors, the far ends of its Dependency links
(`System.LinkTypes.Dependency-Reverse`), `[]` for none. Ajour turns them into
a spec's blocking order, Start / Then / Last. The links come with the work
items the sync already reads, and each item sends its first 100, as many as
Ajour keeps. A predecessor the sync doesn't return is read 200 at a time,
one batch after another, fields only, and sent as a context item, so Ajour
knows whether it is done. Those reads count with the sync's others against
its 10,000 work items read. One past that, or one the token can't read, is
still named, by its address, with no context item: Ajour counts it as open.

A changed-since check reads no blocking links, and leaves `blockedBy` out:
Ajour keeps the links it has until the next full sync. With no profile on,
the plugin reads none. Reading links needs only Work Items (Read).

It also declares `blockers.write` (les-cabochons/ajour#1093), so an agent
can set what blocks an item. `writeSettle` takes `addBlockedBy` and
`removeBlockedBy`, the blockers' source ids, which must be work items of the
connection's organization and not the item itself. It reads the item with
its links and revision, removes the Dependency-Reverse links to the blockers
to remove, from the last index down, and adds one for each new blocker. A
blocker already linked, or one to remove that isn't, writes nothing; a
successor link is never touched. The links go in the same update as the
state, priority, assignee, title and tags, which starts with a `test` of
`/rev`: when someone changed the item after the read, the write fails with
"The work item changed after Ajour read its links, so Ajour changed nothing.
Set the blockers again." `writeBlockers` in `src/blockers.ts` does the same
on its own, for a create that links blockers after it makes the item.
Writing links needs Work Items (Read & write), and Ajour counts it under the
connection's Edit work items.

## Activity

The manifest declares `activity`, so Ajour's backlog peek lists a work item's
creation and its state and assignee changes, newest first
(les-cabochons/ajour#1086). `listItemActivity` reads the item's revision
number, then `workItems/{id}/updates` from the newest revisions back, 200 at a
time and at most 1,000, until it has the changes Ajour asked for. Link changes
made on their own add updates past the revision: when five forward pages
don't reach the end, it finds the end with one-update reads before it reads
back from there, and fails, so the peek says Activity couldn't load, rather
than answer older changes as the newest or none at all. Each change names who
made it, in the id space of comment authors, the time Azure DevOps changed the
item, and its revision. A settle write answers the revision it made, so Ajour
can mark the changes its MCP server wrote for certain. Ajour reads it when the peek opens and never stores
it. It needs only Work Items (Read); the updates endpoint is new in 2.23.0,
so updating asks the user to review the plugin's access once.

## Descriptions

Each sync sends a work item's full description as `description`, beside the
old 4,000-character `note` that Ajour versions before synced descriptions
read (Ajour's ADR 0009):

- An HTML description is converted to Markdown. The converter names what
  Markdown cannot hold and it dropped, in `lost`: text colour, highlight,
  font (except on code), underline, text alignment, superscript, subscript,
  checkboxes, embedded content, merged table cells and line breaks in table
  cells. Bold, italic and strikethrough set by a style become Markdown
  emphasis. Images are kept as Markdown images with their attachment address
  and never count as lost; an image's width, height and size styling travel
  in its address as `#ajour-image?width=…`, so a write gives them back. Other
  image styling or attributes, table header cells (a write gives tables none,
  as Azure DevOps' editor does), list numbering styles, runs of blank lines
  in code, formatting inside code and plain text set inside emphasis are
  named in `lost`. Any other tag, attribute or style the reader does not
  know, a style set twice or `!important`, is named "other formatting": only
  what is known to come back on write leaves a description editable.
- An HTML description whose Markdown would not write back as itself, through
  the converter `writeDescription` uses, also names "formatting Ajour cannot
  write back" in `lost`, so Ajour keeps it read-only: an edit there would
  change parts the user never touched.
- A description stored as Markdown is kept as written, with nothing lost.
- Mentions become `[@Name](mention:<identity id>)`, as in comments. A
  Markdown description names people only by id, so its mentions show the
  assignee's name, or "someone" for anyone else.
- A description longer than the 64,000 characters Ajour stores is cut, with
  `cut: true`, so Ajour shows it read-only.

`readDescription` returns a work item's current description the same way.
Ajour reads it when the user starts editing and before it saves. Reading needs
Work Items (Read). The manifest declares `description` with `write: true` and
Azure DevOps' limit of 1,000,000 characters.

`writeDescription` writes the user's edit back, which needs Work Items (Read &
write):

- It reads the item with its revision. If its description, converted as a
  sync converts it, is no longer Ajour's `expected` text, it writes nothing
  and answers `conflict` with the current description. If the text is the
  same but now cut, it writes nothing and says why. If it is lossy, as after
  a colleague added formatting, it writes only when each loss is in the
  request's `allowedLoss`: the names Ajour sends once the user, on a
  connection with **Allow lossy conversion** on, saw each loss and saved
  anyway. Even then, the blocks the user did not change keep their HTML,
  formatting included.
- An HTML description keeps the HTML of every block the edit leaves alone,
  and of every space between blocks whose blank lines stayed, exactly as it
  was: its empty editor lines, spacing and markup stay. Only changed or new
  blocks are written from the Markdown, as editor lines (one `<div>` per
  paragraph, an empty `<div><br></div>` between paragraphs). A kept block that
  cannot sit beside the changed text, as a line right below a new list item,
  joins the change. The reader shows an empty editor line between lines as a
  blank line, and keeps non-breaking spaces, so the Markdown and the editor
  agree. If the result would not read back as the whole Markdown written
  would, nothing is written, and the error says to edit it in Azure DevOps. A
  description with no text yet takes the whole Markdown.
- An item that stores its description as Markdown gets Markdown, with
  mentions outside code as `@<identity id>`. Any other gets HTML from a dependency-free
  converter for the Markdown above and the CommonMark people type: headings,
  paragraphs whose line breaks stay line breaks, lists, quotes, code, rules,
  tables, links, images, emphasis, strikethrough and mentions as
  `data-vss-mention` links. Raw HTML stays text, and only web, mail and
  relative addresses become links or images. HTML → Markdown → HTML →
  Markdown returns the same Markdown.
- Converted text over 1,000,000 characters is refused with the count.
- The patch tests the revision it read, so a change made in between answers
  `conflict` rather than being written over. Any other refusal, such as a
  missing permission, is passed on as it is.

## Comments

`listItemComments` returns a work item's comments for Ajour's item page,
through the work item Comments API (`7.1-preview.4`). Ajour asks for the
newest page and then earlier ones; the plugin reads Azure DevOps newest first
and returns each page oldest first, with the total and a continuation cursor.

- HTML comments go through the same converter as descriptions. Markdown
  comments stay as written.
- Mentions become `[@Name](mention:<identity id>)`. A Markdown comment's
  `@<id>` takes its name from the rendered text.
- Reactions map to Ajour's names: like, dislike, heart, hooray, smile as
  laugh, and confused.
- The viewer comes from `connectionData`, in the same id space as comment
  authors.

`postItemComment` posts a comment at once, as Markdown, so Ajour's text
reaches Azure DevOps as written. Ajour's mentions go as `@<id>` mentions, which
notify the person.

`editItemComment` and `deleteItemComment` change or remove the user's own
comments; Ajour offers them only there, and sends a delete once its Undo toast
closes. An edit goes as Markdown, like a new comment.
`setItemCommentReaction` adds or removes the user's reaction, then returns the
comment's reactions.

`searchItemPeople` suggests people for Ajour's @ mentions. Azure DevOps has
no list of the people allowed on one work item, so it suggests, in order:

1. The people on the item: who it is assigned to, who created and last
   changed it, and who wrote its newest 100 comments.
2. The people active in its project: who the work items changed in the last
   180 days (up to 200) are assigned to, and who created and last changed
   them. This needs only Work Items (Read), so it reaches past the item even
   when the token can't search identities. Ajour runs each call in a fresh
   worker, so it is asked for on every search, at the same time as the item,
   from the project named in the item's source id.
3. The organization's active users from the identities service, matched as
   Azure DevOps decides. This needs Identity (Read).

The first two match when each word of the query starts a word of the
person's name or account, ignoring accents, so a last name finds them. A
bare @ asks with no query and gets the first two, without the organization
search. Each suggestion carries the person's email when Azure DevOps names
one, so Ajour can show it under the name. Each request gets 4 seconds. A
search may fail or run out of time; only all of them failing fails, and a
failed comments request still leaves the item's assignee, creator and last
editor.

On each sync, for the items the user settled, the plugin reads the newest 20
comments and returns those posted since the settle as `commentFacts`: id,
author, time and whether they mention the user, never the text. Ajour brings
the item back when one is from someone else. An item whose comments fail is
skipped; the sync goes on. It spends at most 10 seconds on comments, 4 per
request. It goes 200 items at a time, most recently settled first, starting
from a random point each sync, so an item skipped once gets its turn at a
later sync. In each batch it reads the items changed since their settle
first.

Reading comments needs Work Items (Read). Posting, editing, deleting and
reacting need Work Items (Read & write) and the connection's **Edit work
items** choice. Searching the organization needs Identity (Read) and the
**Search people across the organisation** choice; without them, it suggests
only the people on the item and in its project.
Ajour never stores comment text.

## Pull requests

The plugin also declares Ajour's code host capability. `syncPullRequests`
returns provider-neutral facts for active pull requests across the
organization that you created, or where you are a reviewer, directly or through
one of your teams when **Include team review requests** is on. Pull requests
Ajour tracks that left those searches are fetched by id, so Ajour sees them
complete or get abandoned. A repository is reported as `project/repository`.

Microsoft documents the pull request list per project only, though its own
tools list them for the whole organization. The plugin tries the
organization-wide list first. When it answers 404, which Azure DevOps also
returns for something the token cannot see, the plugin searches each project
among the repositories the token can read. Pull requests sync on the interval while **Sync
pull requests automatically** is on, separately from **Auto sync to backlog**.

| Ajour fact              | Azure DevOps source                                                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review requests         | Reviewers who have not voted or declined. A team reviewer includes you when you are a member of the team.                                                      |
| Review request events   | `ReviewersUpdate` system threads: who added which reviewers, and when.                                                                                         |
| Reviews                 | `VoteUpdate` system threads. Approved and approved with suggestions are approvals; waiting for author and rejected request changes; a reset vote is dismissed. |
| Comments                | Text comments in every thread. Mentions are `@<your identity id>`.                                                                                             |
| Last push and its actor | The latest pull request iteration and who pushed it.                                                                                                           |
| Checks                  | Build and Status policy evaluations.                                                                                                                           |
| Approvals               | Each reviewer's vote, people and groups, except those who declined, with whether the reviewer is required.                                                     |
| Mergeability            | The pull request's merge status.                                                                                                                               |
| Merging on its own      | An active pull request with auto-complete set (`autoCompleteSetBy`).                                                                                           |
| Clone addresses         | The repository's `remoteUrl` and `sshUrl` when the response has them, or else its HTTPS address under the organization and, on Azure DevOps Services, its SSH one. |
| Head branch and fork    | `sourceRefName`, and `forkSource` for a pull request from a fork, with the fork's addresses.                                                                    |
| Branches                | `targetRefName` and `sourceRefName`, without `refs/heads/`, so Deck finds stacked pull requests; no source branch for a fork without its repository.                                                               |
| Base commit             | The latest iteration's `commonRefCommit`, where its head met the target branch, so Deck sees a layer below that moved since.                                   |

A sync never returns comment or review text to Ajour. Pull requests need the
**Code (Read)** scope, and **Project and Team (Read)** to find your teams.
Teams count, other security groups do not: the plugin never guesses
membership. If a pull request's policy evaluations cannot be read, its checks
read as none.

### Conversation and checks, for Deck

Deck's review page shows a pull request's conversation and checks:

- `getPullRequestConversation` reads the pull request, its iterations and its
  threads, with their positions tracked to the latest iteration. Each thread on
  a file becomes a review thread on the head's lines, or the base's for lines
  only the base has, or on the whole file; fixed, won't fix, closed and by
  design threads are resolved. The timeline holds the opening, each iteration,
  each vote as a review, each comment on the whole pull request and the other
  system messages as Azure DevOps phrased them. Azure DevOps doesn't share
  which files you marked viewed. The merge methods are those the target
  branch's "Limit merge types" policies allow (`GET
  /{project}/_apis/git/policy/configurations`), each one of every policy that's
  on: no fast-forward as merge, squash, and rebase and fast-forward as rebase.
  The policy's older form allows squash, or only a merge commit. A
  semi-linear merge has no method in Deck. A policy on another repository or
  branch never counts. Without a policy, or when the
  token can't read them, every method is offered, and Azure DevOps refuses
  one its policy forbids at the merge.
- `getChecks` returns each enabled policy evaluation, as Azure DevOps lists its
  checks: approved passes, rejected and broken fail, not applicable is skipped,
  and queued and running are pending. A build links to its last run.
- `getLinkedTickets` reads the pull request's work item refs, then up to 50 of
  those work items in one read, with their title, state, description (as
  HTML, cut at 65,536 characters) and project, for the link to each one. They
  keep the pull request's order, and one the token can't read is left out.
  Deck heads the pull request's summary with the first one's title. The read
  needs Work Items (Read): with a token that has only Code (Read), it fails,
  and Deck says the linked tickets couldn't be read.
- `getPullRequestVersions` returns the pull request's iterations for Deck's
  versions bar (les-cabochons/ajour#787), read with their commits
  (`includeCommits=true`): each iteration keeps its number, its source
  commit as the head, its common commit as the base, the push's date (or
  the iteration's), whether it was a force push or a rebase, and its
  commits oldest first, at most 250. The answer says versions are
  iterations, so Deck names them so.
- `syncPullRequests` names the branch the pull request merges into, without
  `refs/heads/`.

### Reviewing, from Deck

Deck's draft review writes at once (Ajour's ADR 0002), behind **Review pull
requests**:

- `postComment` posts a comment as a new active thread: on the head's lines
  (the right side of the file), the base's (the left side), from the first
  line of a range, or on the whole pull request without an anchor. Line
  comments sit on the iteration whose head is the commit you reviewed,
  compared with the common commit of the source and target branches, the
  diff Deck showed (`iterationContext` with both comparing iterations set to
  that iteration). When no iteration has that commit any more, the comment
  fails and asks you to open the pull request again.
- `submitReview` has no review to submit on Azure DevOps. It posts a thread
  for each line comment and one for the summary, then sets your vote:
  **Approve** votes 10, **Request changes** votes -5, "Wait for author", and
  **Comment** leaves your vote as it is. Every submit checks the head you
  reviewed first, a vote with no comments too: a head no iteration has fails,
  and so does an approval of an iteration that isn't the latest, since a vote
  counts for code you didn't read. Nothing is posted then. An approval reads
  the latest iteration again right before its vote: when a push landed while
  the threads posted, it sends no vote and answers that the vote was
  withheld for new commits, without failing: the threads are on the pull
  request, so Ajour takes them out of your draft, tells you your vote wasn't
  sent, and a later approval sends the vote alone, with no thread twice.
  Azure DevOps has no vote bound to a head, so a push in the moment between
  that read and the vote, one request long, still gets the vote.
- Each thread of a submit carries Ajour's submission id in a thread property,
  `Ajour.ReviewSubmission`, which Azure DevOps doesn't show. Ajour keeps the
  id with the draft review until the submit succeeds, so a retry, after a
  restart too, reads the pull request's threads and posts only the places
  with no thread of yours for that submission, then votes. A thread of
  another submission, or of none, never holds a comment back. A comment
  posted on its own carries its submission the same way, and its retry
  returns the thread an earlier try left. Ajour runs the tries of one
  submission one at a time.

The rest of a review round, from 2.8.0:

- `replyToThread` adds a comment at the end of a thread, under its first
  one. Azure DevOps comments carry no properties, and a hidden mark in the
  words might show, so a reply carries no submission: a retry reads the
  thread, and when it holds a comment of yours from around the first try on
  (two minutes before, for the clocks to disagree), it posts nothing and
  answers that it can't tell, so Ajour asks you before posting again.
- `setThreadResolved` sets a thread's status to fixed, or back to active.
- There is no `setFileViewed`: Azure DevOps doesn't share which files you
  marked reviewed, so Deck keeps its viewed marks on your computer.

### Author actions, from Deck

On a pull request you created, Deck edits the title, marks it as a draft or
publishes it, and completes it after a confirmation, each at once and behind
**Review pull requests**:

- `updatePullRequest` sends the title, the draft state or both in one update
  (`PATCH /{project}/_apis/git/repositories/{repository}/pullRequests/{id}`),
  and answers with the title and draft state Azure DevOps then holds.
- `mergePullRequest` completes the pull request with the merge strategy you
  chose: merge as no fast-forward, squash, or rebase as rebase and
  fast-forward. The merge commit's message is your commit title, then your
  message after a blank line; a rebase has none. It completes at most once,
  and only at the head you read: it first reads the pull request, and one
  already completed at that head is the answer to a retry whose first answer
  was lost. It refuses a pull request that moved on, is abandoned or is a
  draft, and sends the head as `lastMergeSourceCommit`, so Azure DevOps
  refuses the completion if a push landed since. A completion Azure DevOps
  already took at that head and is still merging (a `completionQueueTime`,
  with `mergeStatus` queued) is answered as still completing, and isn't sent
  again. When the completion fails, it reads the pull request again, since
  Azure DevOps may have completed it, or taken it, before its answer was
  lost: only a completed pull request or a `completionQueueTime` newer than
  the first read's counts, since Azure DevOps also says queued while it works
  out mergeability in the background, and otherwise the failure stands.
  While Azure DevOps is still completing it, the answer has no merge commit
  yet; one Azure DevOps says failed, with
  conflicts or refused by a policy, fails with its reason. It sets no other
  completion option, so the source branch stays and linked work items keep
  their state.

Ajour lets the user turn work items and pull requests on and off separately.
`validateConnection` receives the capabilities that are on as its second
argument and checks only their access, so a pull-request-only token needs no
work item scope. The fields of each capability declare it, so Ajour hides them
while it is off.

### Pull request content, for Deck

Deck builds a pull request's diff itself, from both versions of each changed
file, so its hunks match Review Deck's. The plugin gives it what it needs,
behind the read-only **Pull requests** choice and the **Code (Read)** scope:

- `getPullRequestContent` reads the pull request by its id, its iterations,
  and the changes of the latest iteration against its common commit
  (`$compareTo=0`), 2,000 a page. That is the comparison Review Deck shows
  and publishes guides for. The head is the iteration's source commit and
  the base its common commit: where the head and the target branch met when
  the iteration was pushed, Azure DevOps's own merge base, which a later
  commit on the target branch doesn't move. An iteration never changes, so a
  push while the changes are read can't mix two heads. Without a common
  commit it fails rather than diff from elsewhere. Folders and submodules,
  which have no content to read, are left out, and so is a file whose path
  is longer than Ajour's 1,000 characters. The change
  types read as Review Deck reads them: an addition or a deletion first, then
  a rename with its previous path, and anything else is an edit. Azure
  DevOps counts no lines and doesn't say a file is binary, so every file
  reads as text with no lines counted; Deck learns otherwise when it reads
  the file. A pull request that changes more than 3,000 files fails, rather
  than show part of it as the whole.
- `getFileContent` reads one file at a commit through items, raw
  (`application/octet-stream`), with the path in the query, so any name the
  repository holds can be read. Git LFS files are read as their pointers, as
  Review Deck reads them. A file Ajour can't read whole is answered as
  binary, so Deck shows it without its lines: one with a NUL byte, one longer
  than 5,000,000 characters, and one over the broker's 8 MB answer limit. A
  file Azure DevOps doesn't have at that commit is missing; a repository the
  token can't read fails with Azure DevOps's message, and so does an answer
  that describes the item instead of holding its bytes. A JSON file served as
  JSON is read as its text.

## Priority levels

Ajour has four priority levels: Urgent, High, Medium and Low. The connection
has one field per level that says which values of the priority field mean that
level. Each holds one whole number such as `1` or an inclusive range such as
`1-3`. The defaults are Urgent `1`, High `2`, Medium `3` and Low `4`, the
standard Azure DevOps priorities. For a custom field such as "MS Priority"
that runs from 1 to 100, you could use `1-25`, `26-50`, `51-75` and `76-100`.

On sync, an item gets the level whose range holds its value. A value outside
every range, or an empty priority field, gives the item no priority. When
Ajour writes a priority, the connector sends the lowest value of that level's
range. Leave a level empty to give it no values. Ajour cannot write that level.

Saving the connection rejects a level that is not a whole number or a range, a
range whose start is above its end, and two levels whose ranges overlap.

## Estimate fields by work item type

The connection names one Original estimate, Remaining and Completed field.
Some processes keep estimates in different fields by type: on Scrum, Product
Backlog Items and Bugs use Effort, and Tasks use Original Estimate. Under By
work item type, Ajour lists the types of the connection's synced items, and
each can name its own field for any of the three. An empty one uses the
connection's field.

The sync reads each estimate from the field the item's type uses, and an
estimate edited in Ajour is written back to that field. One cleared in Ajour
clears the field, since 2.2.0. Type names match
`System.WorkItemType` trimmed, in any case. Saving the connection resolves
every field a type names against the organization's field list, as it does
the connection's own, and refuses one it can't find with a message that
starts with the type's name. A connection saved before 2.1.0 has no fields by
type and syncs as before.

Since 2.2.0, the form also asks the plugin about the types when it opens on a
saved connection (`describeItemTypes`, behind
`capabilities.connector.itemTypes`). The plugin
finds the projects of the sample items Ajour sends, in one batch request, and
reads each project's types with `GET {project}/_apis/wit/workitemtypes`. A
type comes from the project of its own sample item, since projects on other
processes can give the same type other fields. Ajour runs each call in a
worker of its own, so the plugin keeps nothing between calls. For each type
it answers:

- its icon, from `GET /_apis/wit/workitemicons/{icon}?color={color}&v=2` on
  the organization address, one request per icon and colour. The answer must
  be one SVG holding one path, at most 20,000 characters, or the type has no
  icon. A failed icon request never fails the lookup.
- its fields, by display name and reference name, or none when Azure DevOps
  leaves the list out, so Ajour doesn't claim the type lacks a field.
- the fields to propose, among those the type has: Original Estimate, Effort,
  Story Points, then Size for the original estimate, Remaining Work for
  remaining, and Completed Work for completed.

It also answers the project's other types, for Add a type, leaving out
disabled types and those for test management and code or feedback requests.

## License

[MIT](LICENSE)

### Refresh from Ajour

Ajour can refresh the backlog or one open item. A refresh syncs both ways: it
uploads local estimate changes, like every sync. With a recent Ajour build, the item refresh fetches its Azure DevOps ID
directly, even when it no longer matches the connection's assigned-items query.
Ajour shows progress and the last successful sync time in the backlog and item
views. A failed request leaves that successful time unchanged.

## API 4 release

Version 2.0.0 requires Ajour's API 4 host. The major version marks that host
compatibility change and supersedes main's 1.2.0 and the port's unreleased 1.2.0.
It retains main's individual item refresh, estimate uploads during refresh,
and assignee sync, suggestions and settle writes. Refresh passes `sourceIds`
to sync, reads those items outside the configured query, and uses the same
estimate conflict checks and access controls as a full sync. Local source IDs
remain stable when a project's URL changes.
