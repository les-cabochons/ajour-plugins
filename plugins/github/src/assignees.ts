import type { GitHubConfig } from "./config.ts";
import type { ConnectorSearchAssigneesRequest, ConnectorSearchAssigneesResult } from "./contract.ts";
import { GitHubClient, splitRepository } from "./github.ts";
import { personOf, requireIssueRef } from "./issues.ts";

const ASSIGNABLE_USERS_QUERY = `query($owner: String!, $name: String!, $query: String, $first: Int!) {
  repository(owner: $owner, name: $name) {
    assignableUsers(query: $query, first: $first) { nodes { login name } }
  }
}`;

/**
 * The people who can be assigned in the issue's repository, for the settle
 * dialog (ajour#1082): those whose login or name matches the query, or the
 * repository's first ones for an empty query. Each is a person by login,
 * the id `writeSettle` takes as `assignee`.
 */
export async function searchIssueAssignees(
  config: GitHubConfig,
  request: ConnectorSearchAssigneesRequest,
): Promise<ConnectorSearchAssigneesResult> {
  const ref = requireIssueRef(config, request.sourceId);
  const [owner, name] = splitRepository(ref.repository);
  const query = request.query.trim();
  const data = await new GitHubClient(config.connectionId).query<{
    repository: { assignableUsers: { nodes: { login: string; name?: string | null }[] } } | null;
  }>(ASSIGNABLE_USERS_QUERY, { owner, name, query: query || null, first: request.limit });
  return { people: (data.repository?.assignableUsers.nodes ?? []).map(personOf) };
}
