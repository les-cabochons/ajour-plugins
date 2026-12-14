# Ajour Code Host - GitHub

Ajour Code Host - GitHub brings your GitHub pull requests into Ajour: the ones
you wrote and the ones you were asked to review. It also syncs the issues
assigned to you into the backlog. It implements the connector and code host
capabilities of Ajour's plugin API version 4.

The plugin runs in a sandboxed worker with no network, disk or Node access.
Every request goes through `ajour.http`, which Ajour's broker sends for it.
The broker builds the URL from the GitHub URL the user saved and attaches the
token as a bearer credential, so the plugin never sees the token.

## What it does today

- `validateConnection` checks the token and names the account.
- `syncPullRequests` returns provider-neutral facts for open pull requests you
  authored, were asked to review (directly, or through a team when **Include
  team review requests** is on), or already reviewed. Pull requests Ajour
  tracks that left those searches are fetched directly, so Ajour sees them
  close.
- **Only these** and **Never these** filter by organization, user or
  `owner/repository`. **Hide drafts** drops open drafts. Filters never hide a
  pull request that closed.

Ajour decides what needs you from these facts. The plugin only reports them.

Each pull request's facts also say where its repository is cloned from: the
repository's HTTPS and SSH clone addresses, its head branch, and, for a pull
request from a fork, the fork and its addresses (`repositoryIdentity`, from
GraphQL's `url`, `sshUrl` and `isCrossRepository`). Deck uses them to find
your local clone of the repository. A deleted fork is left out. The plugin
never runs git: Ajour fetches the pull request into your clone itself.

### Pull request content, for Deck

Deck builds a pull request's diff itself, from both versions of each changed
file, so its hunks match Review Deck's. The plugin gives it what it needs:

- `getPullRequestContent` lists the changed files, their statuses and a
  renamed file's previous path, at most 3,000, from the merge base to the
  head. It reads the pull request, then the second page of the comparison
  of its base and head, which names the merge base without any file's
  patch: `base.sha` is the base branch's tip when the pull request last
  changed, not where the head branched off. Without a merge base it fails
  rather than diff from the tip. It reads the pull request again after its
  files, and starts over once if a push landed meanwhile, so the files and
  the head match. The patches GitHub sends with the file list
  are left out. A file with no patch and no line counted is marked binary,
  as a guess. A file whose path is longer than Ajour's 1,000 characters is
  left out.
- `getFileContent` reads one file at a commit, raw. A file Ajour can't read
  whole is answered as binary, so Deck shows it without its lines: one with
  a NUL byte, one longer than 5,000,000 characters or over the broker's
  8 MB answer limit, and one whose name the broker can't request (a `%`,
  `;` or `\` in it). A file that is not at that commit is missing.

### Conversation and checks, for Deck

Beside the diff, Deck's review page shows the pull request's conversation and
its checks:

- `getPullRequestConversation` reads, through GraphQL and page by page, the
  description, the review threads with their path, side, lines, resolved and
  outdated marks and comments (up to 500 per thread), the timeline (comments,
  reviews, commits, force pushes, renames, review requests, draft and ready
  changes, merges, closes and reopens, after an "opened" event), the files you
  marked viewed and the merge methods the repository allows. It keeps Ajour's
  limits: 2,000 threads, 5,000 timeline events and 3,000 files. Of the
  repository's merge methods, it offers only those every pull request rule
  on the target branch allows (`GET
  /repos/{owner}/{repo}/rules/branches/{branch}`, at most 500 rules), and no
  merge commit when a rule requires a linear history, since GitHub refuses
  the others. When the rules can't be read, without access or
  on a GitHub Enterprise Server older than rulesets, it offers the
  repository's methods, and GitHub's refusal of one says why.
- `getChecks` reads the check runs and commit statuses on the head, at most
  500, each with its name, its state (pending, success, failure or skipped:
  cancelled, timed out and action required count as failures; neutral,
  skipped and stale, a run that never completed, as skipped) and its link
  when it's http or https.
- `syncPullRequests` adds each reviewer's vote: their latest approval or
  change request, then each person or team asked who hasn't given one, the
  base and head branches' names (`baseRefName`, and `headRefName` but for a
  deleted fork's, which isn't the repository's branch of that name), and the base
  commit (`baseRefOid`), so Deck finds stacked pull requests and a layer
  below that moved since (les-cabochons/ajour#788). `baseRefOid` is the base
  branch's tip when the pull request last changed, not where the head
  branched off, so that check is best effort on GitHub.
- `syncPullRequests` says a pull request is merging on its own
  (`merging`) while auto-merge is on (`autoMergeRequest`) or it waits in
  the merge queue (`mergeQueueEntry`), so Deck can tell it apart
  (les-cabochons/ajour#1030).

### Versions, for Deck

Deck's versions bar lists a pull request's pushes, and compares the one you
reviewed with the latest (les-cabochons/ajour#787). GitHub keeps no record
of a plain push, so `getPullRequestVersions` reads them from the timeline,
through GraphQL and page by page: each force push is a version at the
commit it pushed, with the commits the timeline lists after it, and the
commits listed between two other events (a review, a comment, a force push)
are one push. A review names the commit it reviewed, so the push ends
there: GitHub lists a commit by its date, and one committed before a review
may have been pushed after it. A push is dated by its last commit, after the
event it follows and never after the one that closed it. The last version is always the
pull request's head; after a force push, or a push the timeline doesn't
list, it brings the head's commits no earlier version had. GitHub doesn't
say where an older head met the base branch, so the versions carry no base,
and Deck reads an older version against the head's base unless it cached
that version before. At most 500 versions, each with at most 250 commits.

### Linked tickets, for Deck's summary

`getLinkedTickets` reads, in one GraphQL query, the issues the pull request
closes or is linked to, as GitHub lists them under Development: by a closing
keyword or a link added by hand. It returns at most 50, each with its number,
repository, title, body (cut at 65,536 characters), link and state, "Open" or
"Closed". Deck heads the pull request's summary with the first one's title.
An issue the token can't read is left out. GitHub links closing keywords only
for a pull request into the default branch, so for a stacked layer the plugin
also reads, in a second query, the issues its description names with a
closing keyword ("Fixes #12", "closes acme/web#3") that aren't linked
already, after the linked ones. A named issue or repository that doesn't
exist is left out; any other failure fails the read, so Deck says the
tickets couldn't be read and tries again on the next open.

### Reviewing, from Deck

Deck's draft review writes through two operations, each at once (Ajour's
ADR 0002):

- `postComment` posts one comment: on lines of the diff at the commit you
  reviewed (`POST /repos/{owner}/{repo}/pulls/{number}/comments`, the head's
  lines on the right side and the base's on the left, from the first line of
  a range), or on the conversation without an anchor (`POST
  /repos/{owner}/{repo}/issues/{number}/comments`).
- `submitReview` submits a review in one call (`POST
  /repos/{owner}/{repo}/pulls/{number}/reviews`): its verdict as `APPROVE`,
  `REQUEST_CHANGES` or `COMMENT`, its summary when there is one, and every
  line comment of the draft. GitHub holds no pending review.
- GitHub takes no idempotency key, so a review's or comment's body starts
  with an HTML comment naming Ajour's submission id, `<!-- ajour-review: … -->`,
  on a line of its own before your Markdown, which GitHub's pages don't show
  and Ajour leaves out when it reads the conversation, wherever an edit left
  it. Ajour keeps the id with the draft review until the write succeeds, and a
  retry also says when the first try was sent. A retry first reads the pull
  request's reviews (or, for a comment on the conversation, its comments)
  through GraphQL, newest first and page by page, back to the first one
  whatever its time, since this computer's clock may run ahead of GitHub's,
  for one of yours that carries it: when the answer to an earlier try was lost
  after GitHub took the review, the retry returns that review and posts
  nothing again. A review or comment of yours from around the first try on
  that names no submission, as when someone edited the mark out, or a look
  that runs out of pages (20) before the first one, makes the answer
  uncertain: the plugin posts nothing, and
  Ajour asks you before posting again. Ajour runs the tries of one submission
  one at a time.

The rest of a review round, from 0.9.0:

- `replyToThread` replies at the end of a review thread, to its first
  comment (`POST /repos/{owner}/{repo}/pulls/{number}/comments/{id}/replies`),
  as GitHub's own Reply does. It carries the same mark, and a retry reads the
  thread's comments newest first, page by page, for yours that carries it,
  uncertain on the same terms as a comment.
- `setThreadResolved` resolves or unresolves a thread, through GraphQL's
  `resolveReviewThread` and `unresolveReviewThread`. Those name the thread
  alone, so the plugin first reads the thread's pull request and refuses a
  thread of another repository or pull request than the request's, with
  "This review thread belongs to another pull request.", changing nothing.
  `replyToThread` checks the thread it reads the same way before it posts.
- `setFileViewed` ticks or clears a file's **Viewed** box, through GraphQL's
  `markFileAsViewed` and `unmarkFileAsViewed`. GitHub keeps the mark for the
  pull request's head, so the plugin marks a file viewed only while the head
  is the one you read in Deck, and refuses once new commits arrived.
  Clearing it needs no check.

### Author actions, from Deck

On a pull request you opened, Deck edits the title, converts it to a draft or
marks it ready, and merges it after a confirmation, each at once:

- `updatePullRequest` edits the title (`PATCH
  /repos/{owner}/{repo}/pulls/{number}`) and changes the draft state through
  GraphQL, `convertPullRequestToDraft` or `markPullRequestReadyForReview`,
  which GitHub's REST API can't. It answers with the title and draft state
  GitHub then holds, and sends nothing for a draft state already set.
- `mergePullRequest` merges with the method you chose, among those the
  repository allows (`PUT /repos/{owner}/{repo}/pulls/{number}/merge`), with
  your commit title and message, none for a rebase. It merges at most once,
  and only at the head you read: it first reads the pull request, and one
  already merged at that head is the answer to a retry whose first answer was
  lost. It refuses a pull request that moved on, is closed or is a draft, and
  sends the head as `sha`, so GitHub refuses the merge if a push landed since.
  When the merge fails, it reads the pull request again, since GitHub may have
  merged before its answer was lost. A title and a draft state sent together
  are two calls: when the second fails, the title is already changed.

These endpoints sit behind the connection's **Review pull requests** access
choice. It starts off, and an update that adds it asks for consent once.
While it's off, Ajour refuses the operations before the plugin runs, and its
broker refuses the endpoints. The draft state goes through GraphQL, which no
access choice can hold back, so the plugin also refuses the author's actions
itself while the choice is off, as a second gate. GitHub's GraphQL endpoint is
allowed as a whole, so the token's own permissions stay the real
limit: give it write access to pull requests only if you review from Ajour.

## Issues

The plugin also declares Ajour's connector capability, with settle:

- `syncConnection` returns open issues assigned to you, filtered by **Only
  these** and **Never these**, as backlog items. Issues Ajour tracks that
  closed come back as done, so Ajour archives them. GitHub issues have no
  estimates, so there are no work item updates.
- `listSettleStates` offers Open, Closed and Closed as not planned.
  `writeSettle` closes or reopens the issue. A priority alone writes nothing:
  GitHub issues have no priority.

### Titles

The manifest declares `title` with `write` (les-cabochons/ajour#1094), so an
agent's title edit in Ajour renames the issue. `writeSettle` takes `title`
and renames the issue with the GraphQL `updateIssue` mutation before any
state change, so the write needs no REST endpoint and no new permission: the
token's write access to issues, as closing needs. A title the issue already
has writes nothing. GitHub takes titles of up to 256 characters, more than
the 240 Ajour writes, so the manifest gives no `maxLength`.

GitHub has no single update for a title and a state, so a rename that went
through stays when the state change after it fails. Ajour then shows its old
title until the next sync brings the new one.

### Assignees

The manifest declares `assign` (les-cabochons/ajour#1082), so Ajour's settle
dialog, and a process profile's hand-back, can give an issue to someone.
Assignees go by login.

- Each sync reads all of an issue's assignees (GitHub allows ten) and sends
  one as `assignee`: the login as its id, and the name, or the login when
  there is none. That one is the user when they are among them, else
  GitHub's first. The rest go as `otherAssignees`, so Ajour counts an issue
  the user shares as theirs. An unassigned issue sends `null` and `[]`.
  Every read of issues asks for the `viewer` too, so a check and a refresh
  put the user first as a full sync does.
- A full sync also sends the user as `viewerAssignee`, from the search
  query's `viewer`, so process profiles tell the user's issues from someone
  else's. A changed-since check and a one-item refresh leave it out.
- `searchAssignees` asks the repository's `assignableUsers` for at most 20
  people matching the typed text, or the first 20 for an empty query.
- `writeSettle` takes `assignee` and replaces only the assignee Ajour
  shows, found the same way from a fresh read: it removes that one and adds
  the new one, in one GraphQL document (`removeAssigneesFromAssignable`,
  then `addAssigneesToAssignable`), and keeps the others. `null` removes
  that one alone. A login already among the others is not added again, and
  an issue that already shows that user writes nothing. GitHub refuses a
  login it doesn't know, and the settle fails with "GitHub has no user …".
  It needs no REST endpoint and no new permission: the token's write access
  to issues, as closing needs.

### Types, parents and sub-issues

Each synced issue comes with its issue type, or "Issue" when its repository
has none, and a link to its parent issue (les-cabochons/ajour#366). Its
parent and all its sub-issues, closed ones included, come as `contextItems`
when they aren't synced issues themselves, so Ajour shows them as items that
open on GitHub. GitHub allows 100 sub-issues per issue, so one page holds
them all. A second query reads them, only for the issues that have some.

Context items never make a sync fail. Ajour refuses a sync result over
8 MiB, so context items fill at most 2 MiB, and never take the result past
6 MiB: the synced issues' parents first, then as many sub-issues as fit. A
sub-issue left out still opens from its parent on GitHub, and the plugin's
log says how many were left out. In a test with 300 synced issues of 100
sub-issues each, a context item takes about 670 bytes, so about 3,000 fit.

The owner, `assignedTo`, is the display name of the assignee sent as
`assignee`, or their login when they have no name; a context item's is its
first assignee's.

Issues stay flat for an Ajour that reads the older fields: `depth` 0,
`selectable` true, closed issues included, and `childCount` 0. An Ajour
without source items ignores `contextItems`.

On a GitHub Enterprise Server without issue types or sub-issues, GraphQL
refuses the fields on the first sync after the plugin starts. The plugin
then stops asking for the missing ones and remembers it for the connection
until it restarts. Each feature the server has stays on: without issue
types, issues are typed "Issue"; without sub-issues, they sync flat, with no
parents or `contextItems`. A server with issue types but no sub-issues keeps
"Task" or "Bug". It reads GraphQL's validation message, "Field 'issueType'
doesn't exist on type 'Issue'".

### Labels

The manifest declares `labels`, so each issue comes with its labels, the
first 20, with their colors, closed issues included
(les-cabochons/ajour#1072). It reads them with the issue, so no extra call
or permission is needed. Every read of an issue takes the same 20, as pull
requests do, so an item and a spec rule see the same labels whichever read
brought the issue; a spec label past the first 20 is not seen.

It also declares `labels.write` (les-cabochons/ajour#1082), so a settle can
add and remove labels, as a process profile's hand-back does. `writeSettle`
takes `addLabels` and `removeLabels` by name. The issue's own labels answer
first: one it already has is not added, one it doesn't have is not removed,
and one to remove comes with its id. Only the labels left to add are looked
up in the issue's repository, and nothing is sent when nothing is left. The
plugin writes them in one GraphQL document, with the `addLabelsToLabelable`
and `removeLabelsFromLabelable` mutations, after an assignee and before a
state change. A label to add that the repository doesn't have fails the
settle: "… has no label …. Create it in GitHub, or turn off Hand back to the
agent." The plugin never creates labels. Like titles, it needs no REST
endpoint and no new permission.

`writeSettle` looks up the assignee and every label before it writes
anything, so an unknown user or a missing label changes nothing on GitHub.
GitHub has no single update for labels, an assignee and a state, so when a
later write fails, the earlier ones stay: Ajour then shows the item's old
labels and assignee until the next sync brings the new ones.

### Changed since

The manifest declares `changedSince`, so between full syncs Ajour can ask for
only the issues that changed (les-cabochons/ajour#1073): about every minute
while you watch the backlog, every 5 minutes while an agent works. The plugin
lists `GET /issues?filter=assigned&state=all&since=…&sort=updated`, closed
issues included, pull requests and archived repositories left out, then reads
those issues with the full sync's GraphQL fields, so types and parents stay.
It keeps the first page's ETag: the next check from the same time sends it as
`If-None-Match`, and GitHub's 304, which costs no rate limit, stands for the
same list. It lists every page; past 10,000 changed issues it fails the check
rather than send part of them, and Ajour runs a full sync next. A GraphQL
failure while it reads them fails the check too, so Ajour never counts it as
fresh; only an issue deleted in between, in a repository it still reads, is
left out. A repository that is gone or that the token can no longer read
fails the check. Full syncs still run at
the connection's interval: only they see issues you were unassigned from.

### Spec trees

The manifest declares `specTrees` (les-cabochons/ajour#1076, Ajour's ADR
0036). With a process profile on, Ajour sends the spec rules of the profiles
on, per repository, and a full sync also returns the whole tree of each spec
in scope as backlog items, whoever has its issues. A spec is in scope when it
is open, in a repository the connection reads, and it is assigned to you, is
the spec of an issue assigned to you (the nearest issue up its parents that
is a spec), or was created by you. Ajour also sends the issues an agent
created through its MCP server on the connection (`created`, ajour#1091):
the plugin reads them by name, once (one assigned to you comes from the
search, and a closed one also serves as the closed tracked issue Ajour
archives), and each is in scope with its tree whatever the rules say, while
its repository's rules are on. So a spec an agent just created stays in
Backlog though it has no sub-issue yet, which a tree-top rule would need,
and nobody has it. One GitHub forbids the token to read, as after an
organization turns on SAML or an IP allow list, is left out like one it
can't see. An issue read or asked for by name once in a sync isn't asked for
again: not while walking up the parents, nor as a closed tracked issue.

The plugin walks up the parents of your issues, then searches `author:@me`
for your open issues: narrowed to the specs' labels when every rule is a
label rule, or to their types (`type:`) when every rule is a type rule, and
to the repositories (`repo:`) and owners (`user:`, which GitHub reads for
an organization too) in "Only these organizations or repositories". A list
of more than 20 splits over several searches: GitHub.com takes far longer
searches, but Enterprise Server documents tighter limits on a search's
length. "Never these" applies to the results. It then reads the sub-issues a
level at a time, about a hundred sub-issues per query and the sub-issues of
at most 40 issues. Each query asks for as many sub-issues per issue as the
most any of its issues has, since GitHub charges the rate limit as if every
list came full, and holds as many issues as keep it inside GitHub's limit of
500,000 nodes, counted from what it asks for. A query of 40 parents asking
for 100 sub-issues each costs about 120 points; asking for what they have
brings a tree of 500 issues to about 15 to 30 points per full sync, of the
token's 5,000 an hour that Deck's pull request syncs also use. A sub-issue in a
repository the connection leaves out stays out with its own sub-issues, and
the spec's own parent comes as context, never as a backlog item. A closed
issue of a tree comes only when Ajour already tracks it, so Ajour archives
it as done.

Every tree comes whole or the sync fails, since Ajour reads an issue missing
from a full sync as one that left its tree, and archives it. So the sync
fails, and applies nothing, when a read of a parent or of one of your specs
fails for any reason but the token not seeing the issue (GitHub answering
it not found or forbidden); when the trees hold
more than 2,000 issues to return (open, or closed and tracked); when they
hold more than 10,000 issues read, closed ones included; when the result is
too large for Ajour; or when more than 1,000 open issues you created match a
search, GitHub search's limit. After a failed full sync Ajour's last full
sync time stays where it was, so every sync that comes due is a full sync
again, and the changed-since checks stop: until the trees fit, or you turn
the process profile off, the connection does not sync at all
(les-cabochons/ajour#1129 would let the plugin send what it could read,
with nothing archived).

A changed-since check reads no tree: the trees refresh at the next full
sync, and a check never removes one. Nor does a sync of named issues, such
as a refresh or an upload of one item: it reads just those issues, whoever
has them, with their parent and sub-issues as context, so it finds any issue
the token can see in the repositories the connection reads, within "Only
these" and "Never these". An issue that is gone, that the token can't see,
or in a repository the connection leaves out comes back missing, and Ajour
says the source didn't return it. An issue found this way that is neither
yours nor in a spec tree leaves Backlog at the next full sync.

### Blocking links

The manifest declares `blockers` (les-cabochons/ajour#1080). While a process
profile is on, which is when Ajour sends spec rules, each issue a full sync
or a refresh returns comes with `blockedBy`: the URLs of the issues that
block it (GitHub's issue dependencies, "Blocked by"), `[]` for none, in
GitHub's order. Ajour turns them into a spec's blocking order, Start / Then
/ Last. The sync's own read of each issue takes its first 20 blockers, so
they cost no extra request; an issue with more gets the rest in one batched
read after (GitHub allows 50). A blocker the sync doesn't return as an item
comes as a context item, so Ajour knows whether it is closed. GitHub counts
a blocker the token can't see, such as an issue in a private repository, but
leaves it out of the list: the plugin sends one `<issue URL>#hidden-blocker-<n>`
for each, with no context item, and Ajour counts it as open. Where GitHub
has `issueDependenciesSummary`, whose `blockedBy` counts the open blockers,
the plugin sends only as many as are open, so a closed hidden blocker holds
nothing; a server without it answers "Field 'issueDependenciesSummary'
doesn't exist", and the plugin names every hidden blocker.

A changed-since check reads no blocking links, and leaves `blockedBy` out:
Ajour keeps the links it has until the next full sync. With no profile on,
the plugin reads none. A GitHub Enterprise Server without issue dependencies
answers the query with "Field 'blockedBy' doesn't exist", and the plugin
syncs without them, remembering it for the connection until it restarts.
Reading dependencies needs only read access to issues.

It also declares `blockers.write` (les-cabochons/ajour#1093), so an agent's
`set_blockers` and a create's `blocked_by` change an issue's "Blocked by"
links. `writeSettle` takes `addBlockedBy` and `removeBlockedBy`, the URLs of
the blockers, in the connection's GitHub. One query looks up every blocker
and the issue's own first 100 blockers before anything is written: a blocker
to link that GitHub doesn't have fails the settle with nothing changed, and
a link the issue already has, or lacks, is left as it is. A blocker to link
must be in a repository the connection syncs, since Ajour wouldn't show it
otherwise; a link to one outside can still be removed. A hidden blocker
(`#hidden-blocker-<n>`) can't be named to GitHub, so a write that names one
is refused. Each link is then its own `addBlockedBy` or `removeBlockedBy`
mutation, after every other change of the settle, so a link GitHub refuses
holds none of them back. Removals go before additions, so an issue at
GitHub's dependency limit that swaps one blocker for another frees the slot
first. The settle then fails, naming the links GitHub
refused or didn't confirm and the links that went through, and saying
whether its other changes, title, state, assignees or labels, went through.
Linking needs write access to issues, and no REST endpoint.

### Activity

The manifest declares `activity`, so Ajour's backlog peek lists an issue's
creation, closes, reopens and assignee changes, newest first
(les-cabochons/ajour#1086). `listItemActivity` reads them from the issue's
GraphQL timeline (`AssignedEvent`, `UnassignedEvent`, `ClosedEvent`,
`ReopenedEvent`), at most 100, with who made each one by login. A close names
the state the issues sync gives, Closed or Closed as not planned. A reopen
whose close is past the events read names no previous state. The creation
comes last, once every earlier event fits. Ajour reads it when the peek opens
and never stores it. It needs only read access to issues.

### Creating issues, for agents

The manifest declares `createItem`, so an agent can create an issue through
Ajour's MCP server, with `create_spec` or `create_work_item` (ajour#1091).
Ajour asks for it only while the connection's **Create work items** access
choice is on, and the plugin checks the choice again: Ajour's broker can't
tell a GraphQL mutation from a query, so the endpoint alone can't hold it
back. Ajour gives the repository, the title and body, the labels and issue
type its process profile creates the issue with (Matt Pocock skills labels
it `ready-for-agent`; Wayfinder labels a map `wayfinder:map` and a ticket
`wayfinder:task`), the assignee for a With change, and the parent issue.

One query looks up the repository, its labels by name, its issue types, the
assignee and the parent first: anything GitHub doesn't have, or a repository
outside the connection's **Include** and **Exclude**, refuses the create with
nothing created. `createIssue` then sets the title, body, labels, assignee and
type at once. Linking the parent with `addSubIssue` is a second mutation:
when GitHub refuses it, the issue stays, and the result names the link as
missing, so the agent doesn't create the issue again. GitHub creates issues
open. The plugin never deletes an issue. A new issue stays in Ajour's backlog
after the next full sync, since Ajour keeps the issues it created and sends
them with every full sync (see Spec trees). It needs the Issues permission
set to Read and write.

Blockers the create links (`blockedBy`, ajour#1093) are looked up in their
own query before the create, so one GitHub doesn't have creates nothing, and
linked after the sub-issue link, one `addBlockedBy` each, as a settle links
them. A link GitHub refuses, or doesn't confirm, keeps the issue and is
named in `missing`.

A failed create says whether GitHub may have made the issue, by the same
rule as Azure DevOps' create. It surely didn't when the plugin refused the
create before asking GitHub, when a lookup failed before the create was sent,
or when GitHub refused the create itself: a 4xx other than 408 with GitHub's
own JSON error, or GraphQL errors with no data. Anything else may follow a
create GitHub made, so the error carries `mayHaveStarted`, and Ajour tells
the agent to look for the issue before creating it again: any error from
Ajour's broker, a redirect, a 408 or a 5xx, a 4xx without GitHub's JSON
error (such as a proxy's page or an empty 401), something unreadable or not
shaped like GitHub's answers, errors beside an answer, or an answer that
doesn't name the new issue. A settle's writes (title, assignees, labels,
state and blocking links) and a comment post follow the same rule, through
the same mutation path: one GitHub didn't refuse may have happened, and its
error carries `mayHaveStarted`. A comment post's error says GitHub may have
posted it and asks the user to check the issue before posting it again, and
Ajour never posts it again on its own. Every write asks Ajour's broker not to
follow a redirect (`redirect: "manual"`), so what a followed redirect answers
is never read as the write's answer. A sub-issue link that wasn't confirmed, such as
one whose answer doesn't name the new issue as the sub-issue, is named as
possibly missing. With a parent, the answer's `parentLinked` says whether the
sub-issue link was confirmed, apart from any blocking link in `missing`.

### Descriptions

The plugin declares `connector.description` with `write` and a `maxLength` of
65,536, GitHub's limit for an issue body:

- Each issue comes with its body as `description`. A body is Markdown already,
  so it is sent as written: `@login` mentions, task lists, alerts and HTML
  included. Only its line endings become Unix ones, without the blank lines
  before it or the spaces after it, as Ajour stores a description. A body
  longer than Ajour's 64,000 characters is cut there and marked `cut`. The
  old 4,000-character `note` stays beside it for older versions of Ajour.
- Nothing is converted, so nothing is lost, except line endings: a body whose
  lines end in more than one way names `line endings Ajour cannot keep` in
  `lost`, since a write gives every line the same ending.
- `readDescription` reads the issue's current body the same way.
- `writeDescription` reads the issue again and writes nothing when its body is
  no longer the text Ajour expects: it answers with a conflict. Otherwise it
  writes Ajour's text as it is, with the body's own line endings and the
  whitespace the read trimmed put back where it was: blank lines at the body's
  start and end, and the last line's trailing spaces, tabs or non-breaking
  spaces on that line, wherever a line diff finds it. They go with a last line
  the user edited, deleted or moved. When the diff cannot tell which line is
  the last one, as when the user repeats it, the write is refused, and the
  user edits the description in GitHub. GitHub has no conditional update on an
  issue, so a change made between that read and the write is overwritten; it
  stays in the issue's edit history.
- Pull requests are not backlog items: their bodies are never written. Deck's
  review page reads a pull request's description and comments to show them.

### Comments

The plugin declares `connector.comments` with a `maxLength` of 65,536,
GitHub's limit for a comment body (ajour#1070, Ajour's ADR 0008). Ajour asks
for comments when an item's page opens and never stores them.

- `listItemComments` reads a page of the issue's comments in one GraphQL
  query: the newest `limit` before Ajour's cursor (`comments(last, before)`),
  oldest first, with the issue's comment count, the viewer, and a cursor for
  the page before while earlier comments remain. A comment is Markdown
  already, so its body is sent as written, `@login` mentions included. A
  person's id is their login; a deleted account is `ghost`. Reactions come
  with their counts and whether you reacted, in Ajour's names; Ajour shows
  them but can't change them yet. An edited comment carries `updatedAt`.
- `postItemComment` posts Ajour's Markdown as written, through GraphQL's
  `addComment`, and returns the comment as GitHub stored it. Ajour calls it
  at once, for the user's comments and an agent's alike; only a comment sent
  with a settle or a snooze waits for that action's Undo window (Ajour's ADR
  0008). REST's issue comment endpoint is the one pull request conversations
  post to, which **Review pull requests** holds back, so issue comments don't
  use it: like the other issue writes, they need no access choice. A comment
  longer than GitHub's limit, counted in characters as GitHub counts them, is
  refused before anything is sent.
- An issue that's gone, a pull request's number or a repository the token
  can't see is refused as "GitHub has no issue owner/repo#n, or the token
  can't see it."
- Editing, deleting, reacting and mentioning from Ajour are not declared yet.

Issues need the Issues permission set to Read and write, to close and reopen
them, write their descriptions back, post comments, and change their labels
and assignees. Ajour lets the user
turn issues and pull requests on and off separately. The fields only one
capability uses declare it, so Ajour hides them while it is off.

### Process profiles

The plugin ships two process profiles in `connector.processProfiles`
(ajour#1074, Ajour's ADR 0035). They are data, never code: Ajour reads the
rules itself, and no profile is on until the user turns it on in the
connection's **Process** section, in order, with overrides per repository.

- **Matt Pocock skills.** A spec from `/to-spec` is the top issue of a tree
  of sub-issues; `/to-tickets` makes its backlog items. The triage labels say
  who has an item: `ready-for-human` is you, `needs-info` someone else,
  `ready-for-agent` an agent, and so is an issue assigned to an agent
  account. Each With change clears the labels that compete with it: putting
  an item with you assigns it to you and labels it `ready-for-human`, with an
  agent labels it `ready-for-agent`, and with nobody removes the triage
  labels and unassigns it. The reason is the newest comment that starts with
  `Needs you:`. Its
  handoff prompts are `/implement-spec {{item.url}}` for a spec and
  `/implement {{item.url}}` for an item.
- **Wayfinder.** A map is the issue labelled `wayfinder:map`, shown as Map;
  its tickets are sub-issues. A ticket's kind decides who has it once it is
  claimed (assigned to you, or to an agent account set on the connection): a
  grilling, prototype or `wayfinder:task` ticket is yours, and a research
  ticket is an agent's. An unclaimed ticket is with nobody. Your agents work
  as you, so putting a ticket with you or an agent assigns it to you, and
  with nobody unassigns it. Ajour refuses to put a research ticket with you,
  or another ticket with an agent, because the kind decides.

Both count Open as not started, Closed as done and Closed as not planned as
dropped. With either on, a full sync brings each spec's whole tree (see Spec
trees). Each profile's `createAs` gives the labels an agent's new spec and
item get (see Creating issues, for agents).

## Requirements

- Node.js 24
- Corepack with pnpm 10.7.0
- `just` (optional, but recommended)

## Development

The plugin runs from its TypeScript source. Ajour serves each `.ts` file to the
worker with its types stripped, so there is nothing to build. The source is
erasable TypeScript only, imports types with `import type`, imports its own
files with a relative path and their `.ts` extension, and imports nothing else
at runtime: nothing resolves a bare import in the worker.

```sh
just install
just test
just typecheck
just verify
```

`just typecheck` checks the source with the rules type stripping sets, and
without Node types, so `Buffer` or `process` in the source fails the type
check. The tests also fail on a `fetch(`, `require(`, `node:` import,
`process`, `Buffer`, `Authorization` or the token's field name in the code,
comments and strings aside, and on a GitHub address built in the plugin.
`just verify` runs the tests and the type checks. From the repository root,
`just verify github` also imports the plugin in plain Node, from only the
files it publishes. The import loads the entrypoint without calling an
operation, so it needs no `ajour` global.

Point a development build of Ajour at this folder with
`AJOUR_DEV_PLUGIN_DIRS`, or choose it on **Settings → Debug**.

The plugin is released through the repository's `ajour.json`. When you change
it, bump the version in `plugin.json` and `package.json`, and keep the two the
same. See [Releases](../../README.md#releases).

## The Ajour SDK

The tests use `createFakeAjour` from `@ajour/plugin-sdk`, which refuses what
Ajour's broker would: an endpoint, derived host, method or header that
`plugin.json` does not declare. The SDK is not on npm yet, so the repository
vendors the packed package in [`vendor/`](../../vendor/README.md), and the
plugin installs it as a `file:` dev dependency, for types and the fake only.
Once it is published, swap the dependency for a version range.

## Install in Ajour

Ajour lists the plugin from the official plugin source. To try a local
change, run `just package github` from the repository root. Then in Ajour
open **Settings → Plugins**, choose **Install from file**, and select
`plugins/github/package/github-<version>.ajour-connector`.

The connection needs a personal access token. A fine-grained token needs the
Issues permission set to Read and write for issues, read access to pull
requests (read and write to review them from Deck) and read access to contents
(read and write to merge from Deck) on the repositories you want, plus
organization members read access for team review requests. A classic token needs `repo` and `read:org`. If team membership cannot
be read, sync reports the missing access. Turn off **Include team review
requests** to keep authored, direct-requested and previously reviewed PRs
without organization access. The plugin does not guess membership. For GitHub
Enterprise Server, set **GitHub URL** to your server, such as
`https://github.acme.com`, and mark the connection as on-premises when the
server is on a private network or uses `http`. Ajour keeps the token in its
vault and never passes it to the plugin. Use `https://github.com` for
GitHub.com, without `www`.

Until the release that switches every plugin to API 4, Ajour admits an API 4
package in development builds only.

### What the plugin may call

`plugin.json` declares two derived hosts, built from **GitHub URL**, with the
endpoints below, and the `Accept`, `Content-Type`, `User-Agent` and
`X-GitHub-Api-Version` request headers. Ajour shows them in the plugin's Access
section, and its broker refuses anything else. The plugin declares no endpoint
on the GitHub URL itself, and the base path of the URL is ignored.

| Host | GitHub.com | GitHub Enterprise Server |
| ---- | ---------- | ------------------------ |
| `rest` | `https://api.github.com` | `{GitHub URL}/api/v3` |
| `graphql` | `https://api.github.com` | `{GitHub URL}/api` |

| Host | Method | Path | Used for |
| ---- | ------ | ---- | -------- |
| `graphql` | POST | `/graphql` | Checking the token, searching and reading pull requests and issues, closing and reopening issues, renaming them, and changing their labels and assignees |
| `rest` | GET | `/repos/*/*/activity`, `/repositories/*/activity` | Attributing a push to the pusher and its time |
| `rest` | GET | `/repos/*/*/issues/*`, `/repositories/*/issues/*` | Reading an issue's description |
| `rest` | GET | `/repos/*/*/pulls/*`, `/repositories/*/pulls/*` | Reading a pull request's head and base, for Deck |
| `rest` | GET | `/repos/*/*/pulls/*/files`, `/repositories/*/pulls/*/files` | Listing a pull request's changed files, for Deck |
| `rest` | GET | `/repos/*/*/compare/*`, `/repositories/*/compare/*` | Finding where a pull request's head branched off, for Deck |
| `rest` | GET | `/repos/*/*/contents/**`, `/repositories/*/contents/**` | Reading a changed file at the base and the head, for Deck |
| `rest` | GET | `/repos/*/*/rules/branches/**`, `/repositories/*/rules/branches/**` | Reading the merge methods a pull request's target branch allows, for Deck |
| `rest` | PATCH | `/repos/*/*/issues/*`, `/repositories/*/issues/*` | Writing an issue's description |
| `rest` | PATCH | `/repos/*/*/pulls/*`, `/repositories/*/pulls/*` | Editing a pull request's title, from Deck (Review pull requests) |
| `rest` | PUT | `/repos/*/*/pulls/*/merge`, `/repositories/*/pulls/*/merge` | Merging a pull request, from Deck (Review pull requests) |

The `/repositories/*` paths are for a renamed or transferred repository: GitHub
redirects its old address to one of that form, and the plugin follows the
redirect only on a path the manifest declares.

`POST /graphql` is allowed as a whole: the broker does not read queries, so the
token's scopes are the limit on what the plugin can read or change. The plugin
loads when needed (`runtime.start`).

Sync includes review-request events and mention flags so Ajour can decide when
an item needs attention without storing comment or review bodies. For a reviewer
whose latest review requests changes, the plugin reads the latest 100 activities
on the head branch, including a fork branch, to attribute its current head SHA to
the pusher and the actual push time. If that activity is unavailable, the actor
stays unknown. Ajour keeps the item settled until a later sync identifies a push
by someone else. Commit authors are not treated as pushers.

## License

[MIT](LICENSE)
