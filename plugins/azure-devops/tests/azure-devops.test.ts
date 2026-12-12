import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchAzureDevOpsImportCandidates,
  syncAzureDevOpsConnection,
  type AzureDevOpsConnectionInput,
  validateAzureDevOpsConnection,
} from "../src/azure-devops.ts";
import {
  DEFAULT_PRIORITY_LEVEL_VALUES,
  parsePriorityLevelRanges,
} from "../src/priority-levels.ts";
import { withWorkItemTypeStates } from "./work-item-type-states.ts";
import { ALL_ACCESS, stubAzureFetch } from "./support/azure-ajour.ts";

function buildConnection(
  overrides: Partial<AzureDevOpsConnectionInput> = {},
): AzureDevOpsConnectionInput {
  return {
    label: "Main connection",
    tenantLabel: "Contoso",
    organizationUrl: "https://dev.azure.com/contoso",
    access: ALL_ACCESS,
    queryScope: "assigned_to_me",
    autoSync: false,
    autoSyncIntervalMinutes: 15,
    priorityLevels: parsePriorityLevelRanges(DEFAULT_PRIORITY_LEVEL_VALUES),
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

describe("Azure DevOps connector priority field resolution", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("resolves a configured display name to the Azure reference name and maps its value to a level", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              name: "MS Priority",
              referenceName: "Custom.MSPriority",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          workItems: [{ id: 123 }],
        }),
      )
      .mockImplementationOnce(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.fields).toContain("Custom.MSPriority");
        expect(body.fields).not.toContain("MS Priority");

        return jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Investigate incident",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
                "Custom.MSPriority": "55",
              },
            },
          ],
        });
      })
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              relations: [],
            },
          ],
        }),
      );

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    await expect(
      fetchAzureDevOpsImportCandidates(
        buildConnection({
          priorityFieldName: "MS Priority",
          priorityLevels: parsePriorityLevelRanges({
            urgent: "1-25",
            high: "26-50",
            medium: "51-75",
            low: "76-100",
          }),
        }),
      ),
    ).resolves.toMatchObject({
      items: [
        expect.objectContaining({
          title: "Investigate incident",
          priority: "medium",
          workItemType: "Task",
        }),
      ],
    });
  });

  it("returns resolved field metadata including WIQL queryability during validation", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              name: "MS Priority",
              referenceName: "Custom.MSPriority",
              type: "integer",
              isQueryable: false,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          workItems: [],
        }),
      );

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    await expect(
      validateAzureDevOpsConnection(
        buildConnection({
          priorityFieldName: "MS Priority",
        }),
      ),
    ).resolves.toEqual({
      priorityField: {
        configuredName: "MS Priority",
        resolvedName: "MS Priority",
        resolvedReferenceName: "Custom.MSPriority",
        type: "integer",
        isQueryable: false,
      },
    });
  });

  it("reads mapped estimate fields from Azure work items", async () => {
    const fieldListResponse = jsonResponse({
      value: [
        {
          name: "Original Estimate",
          referenceName: "Custom.OriginalEstimate",
        },
        {
          name: "Remaining Work",
          referenceName: "Custom.RemainingWork",
        },
        {
          name: "Completed Work",
          referenceName: "Custom.CompletedWork",
        },
      ],
    });
    // One read of the field list resolves all three fields.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fieldListResponse.clone())
      .mockResolvedValueOnce(
        jsonResponse({
          workItems: [{ id: 123 }],
        }),
      )
      .mockImplementationOnce(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.fields).toEqual(
          expect.arrayContaining([
            "Custom.OriginalEstimate",
            "Custom.RemainingWork",
            "Custom.CompletedWork",
          ]),
        );

        return jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Investigate incident",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
                "Custom.OriginalEstimate": 12,
                "Custom.RemainingWork": 8,
                "Custom.CompletedWork": 4,
              },
            },
          ],
        });
      })
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              relations: [],
            },
          ],
        }),
      );

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    await expect(
      fetchAzureDevOpsImportCandidates(
        buildConnection({
          originalEstimateFieldName: "Original Estimate",
          remainingEstimateFieldName: "Remaining Work",
          completedEstimateFieldName: "Completed Work",
        }),
      ),
    ).resolves.toMatchObject({
      items: [
        expect.objectContaining({
          originalEstimateHours: 12,
          remainingEstimateHours: 8,
          completedEstimateHours: 4,
        }),
      ],
    });
  });

  it("pushes non-conflicting local estimate changes back to Azure DevOps", async () => {
    const fieldListResponse = jsonResponse({
      value: [
        {
          name: "Remaining Work",
          referenceName: "Custom.RemainingWork",
        },
      ],
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fieldListResponse.clone())
      .mockResolvedValueOnce(
        jsonResponse({
          workItems: [{ id: 123 }],
        }),
      )
      .mockImplementationOnce(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.fields).toContain("Custom.RemainingWork");
        return jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Investigate incident",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
                "Custom.RemainingWork": 8,
              },
            },
          ],
        });
      })
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              relations: [],
            },
          ],
        }),
      )
      .mockImplementationOnce(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual([
          {
            op: "add",
            path: "/fields/Custom.RemainingWork",
            value: 5,
          },
        ]);
        return jsonResponse({});
      });

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    await expect(
      syncAzureDevOpsConnection(
        buildConnection({
          remainingEstimateFieldName: "Remaining Work",
        }),
        [
          {
            localWorkItemId: "local-1",
            sourceId:
              "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/123",
            remainingEstimateHours: 5,
            estimateSync: {
              remainingEstimateHours: {
                baselineValue: 8,
                remoteValue: 8,
              },
            },
          },
        ],
      ),
    ).resolves.toMatchObject({
      workItemUpdates: [
        {
          localWorkItemId: "local-1",
          fields: {
            remainingEstimateHours: expect.objectContaining({
              status: "pushed",
              nextBaselineValue: 5,
            }),
          },
        },
      ],
    });
  });

  it("clears the Azure field when the local estimate was cleared", async () => {
    const fieldListResponse = jsonResponse({
      value: [
        {
          name: "Remaining Work",
          referenceName: "Custom.RemainingWork",
        },
      ],
    });
    const patches: unknown[] = [];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fieldListResponse.clone())
      .mockResolvedValueOnce(jsonResponse({ workItems: [{ id: 123 }] }))
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Investigate incident",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
                "Custom.RemainingWork": 8,
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ value: [{ id: 123, relations: [] }] }),
      )
      .mockImplementationOnce(async (_input, init) => {
        patches.push(JSON.parse(String(init?.body)));
        return jsonResponse({});
      });

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    // Both sides agreed on 8; the remaining estimate is now blank in Ajour.
    await expect(
      syncAzureDevOpsConnection(
        buildConnection({ remainingEstimateFieldName: "Remaining Work" }),
        [
          {
            localWorkItemId: "local-1",
            sourceId:
              "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/123",
            estimateSync: {
              remainingEstimateHours: { baselineValue: 8, remoteValue: 8 },
            },
          },
        ],
      ),
    ).resolves.toMatchObject({
      workItemUpdates: [
        {
          localWorkItemId: "local-1",
          fields: {
            remainingEstimateHours: expect.objectContaining({
              status: "pushed",
            }),
          },
        },
      ],
    });
    expect(patches).toEqual([
      [{ op: "remove", path: "/fields/Custom.RemainingWork" }],
    ]);
  });

  it("pushes local completed work when the Azure field is initially blank", async () => {
    const fieldListResponse = jsonResponse({
      value: [
        {
          name: "Completed Work",
          referenceName: "Custom.CompletedWork",
        },
      ],
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fieldListResponse.clone())
      .mockResolvedValueOnce(
        jsonResponse({
          workItems: [{ id: 123 }],
        }),
      )
      .mockImplementationOnce(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.fields).toContain("Custom.CompletedWork");
        return jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Investigate incident",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
              },
            },
          ],
        });
      })
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              relations: [],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            null,
            { referenceName: 42 },
            {},
            {
              name: "Completed Work",
              referenceName: "CUSTOM.COMPLETEDWORK",
            },
          ],
        }),
      )
      .mockImplementationOnce(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual([
          {
            op: "add",
            path: "/fields/Custom.CompletedWork",
            value: 2,
          },
        ]);
        return jsonResponse({});
      });

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    await expect(
      syncAzureDevOpsConnection(
        buildConnection({
          completedEstimateFieldName: "Completed Work",
        }),
        [
          {
            localWorkItemId: "local-1",
            sourceId:
              "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/123",
            completedEstimateHours: 2,
          },
        ],
      ),
    ).resolves.toMatchObject({
      workItemUpdates: [
        {
          localWorkItemId: "local-1",
          fields: {
            completedEstimateHours: expect.objectContaining({
              status: "pushed",
              nextBaselineValue: 2,
            }),
          },
        },
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock.mock.calls[5]?.[0]).toContain("/_apis/wit/workitems/123");
    expect(fetchMock.mock.calls[5]?.[1]).toMatchObject({ method: "PATCH" });
  });

  it("preflights missing-field metadata before applying any work item updates", async () => {
    const fieldListResponse = jsonResponse({
      value: [
        {
          name: "Completed Work",
          referenceName: "Custom.CompletedWork",
        },
      ],
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fieldListResponse.clone())
      .mockResolvedValueOnce(
        jsonResponse({
          workItems: [{ id: 123 }, { id: 456 }, { id: 789 }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Existing completed work",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
                "Custom.CompletedWork": 1,
              },
            },
            {
              id: 456,
              fields: {
                "System.Title": "First blank completed work",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
              },
            },
            {
              id: 789,
              fields: {
                "System.Title": "Second blank completed work",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            { id: 123, relations: [] },
            { id: 456, relations: [] },
            { id: 789, relations: [] },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ message: "Metadata unavailable" }, 503),
      )
      .mockResolvedValueOnce(jsonResponse({}));

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    const result = await syncAzureDevOpsConnection(
      buildConnection({
        completedEstimateFieldName: "Completed Work",
      }),
      [
        {
          localWorkItemId: "local-1",
          sourceId:
            "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/123",
          completedEstimateHours: 2,
          estimateSync: {
            completedEstimateHours: {
              baselineValue: 1,
              remoteValue: 1,
            },
          },
        },
        {
          localWorkItemId: "local-2",
          sourceId:
            "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/456",
          completedEstimateHours: 2,
        },
        {
          localWorkItemId: "local-3",
          sourceId:
            "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/789",
          completedEstimateHours: 3,
        },
      ],
    );

    expect(result.workItemUpdates).toMatchObject([
      {
        localWorkItemId: "local-1",
        fields: {
          completedEstimateHours: {
            status: "pushed",
            nextBaselineValue: 2,
          },
        },
      },
      {
        localWorkItemId: "local-2",
        fields: {
          completedEstimateHours: {
            status: "error",
            message: "Azure DevOps request failed (503): Metadata unavailable",
          },
        },
      },
      {
        localWorkItemId: "local-3",
        fields: {
          completedEstimateHours: {
            status: "error",
            message: "Azure DevOps request failed (503): Metadata unavailable",
          },
        },
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock.mock.calls[5]?.[1]).toMatchObject({ method: "PATCH" });
  });

  it("does not expose a next baseline when a blank-field write fails", async () => {
    const fieldListResponse = jsonResponse({
      value: [
        {
          name: "Completed Work",
          referenceName: "Custom.CompletedWork",
        },
      ],
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fieldListResponse.clone())
      .mockResolvedValueOnce(
        jsonResponse({
          workItems: [{ id: 123 }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Rejected completed work",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [{ id: 123, relations: [] }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              name: "Completed Work",
              referenceName: "Custom.CompletedWork",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ message: "Write rejected" }, 400));

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    const result = await syncAzureDevOpsConnection(
      buildConnection({
        completedEstimateFieldName: "Completed Work",
      }),
      [
        {
          localWorkItemId: "local-1",
          sourceId:
            "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/123",
          completedEstimateHours: 2,
        },
      ],
    );

    expect(result.workItemUpdates).toMatchObject([
      {
        localWorkItemId: "local-1",
        fields: {
          completedEstimateHours: {
            status: "error",
            message: "Azure DevOps request failed (400): Write rejected",
          },
        },
      },
    ]);
    expect(
      result.workItemUpdates?.[0]?.fields.completedEstimateHours,
    ).not.toHaveProperty("nextBaselineValue");
  });

  it("reports malformed work item type metadata as a field error", async () => {
    const fieldListResponse = jsonResponse({
      value: [
        {
          name: "Completed Work",
          referenceName: "Custom.CompletedWork",
        },
      ],
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fieldListResponse.clone())
      .mockResolvedValueOnce(jsonResponse({ workItems: [{ id: 123 }] }))
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Malformed metadata",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ value: [{ id: 123, relations: [] }] }),
      )
      .mockResolvedValueOnce(jsonResponse({ value: {} }));

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    const result = await syncAzureDevOpsConnection(
      buildConnection({ completedEstimateFieldName: "Completed Work" }),
      [
        {
          localWorkItemId: "local-1",
          sourceId:
            "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/123",
          completedEstimateHours: 2,
        },
      ],
    );

    expect(result.workItemUpdates).toMatchObject([
      {
        localWorkItemId: "local-1",
        fields: {
          completedEstimateHours: {
            status: "error",
            message:
              "Azure DevOps returned invalid work item type field metadata.",
          },
        },
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH"),
    ).toBe(false);
  });

  it("skips mapped estimate sync when a work item type does not expose that field", async () => {
    const fieldListResponse = jsonResponse({
      value: [
        {
          name: "Remaining Work",
          referenceName: "Custom.RemainingWork",
        },
      ],
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fieldListResponse.clone())
      .mockResolvedValueOnce(
        jsonResponse({
          workItems: [{ id: 123 }],
        }),
      )
      .mockImplementationOnce(async () =>
        jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "PBI without estimate field",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Product Backlog Item",
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              id: 123,
              relations: [],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          value: [
            {
              name: "Title",
              referenceName: "System.Title",
            },
          ],
        }),
      );

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    await expect(
      syncAzureDevOpsConnection(
        buildConnection({
          remainingEstimateFieldName: "Remaining Work",
        }),
        [
          {
            localWorkItemId: "local-1",
            sourceId:
              "https://dev.azure.com/contoso/Maintenance%20and%20Support/_workitems/edit/123",
            remainingEstimateHours: 5,
            estimateSync: {
              remainingEstimateHours: {
                baselineValue: 3,
                remoteValue: 3,
              },
            },
          },
        ],
      ),
    ).resolves.toMatchObject({
      workItemUpdates: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("rejects ambiguous display-name matches during connection validation", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        value: [
          {
            name: "MS Priority",
            referenceName: "Custom.TeamA.Priority",
          },
          {
            name: "MS Priority",
            referenceName: "Custom.TeamB.Priority",
          },
        ],
      }),
    );

    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    await expect(
      validateAzureDevOpsConnection(
        buildConnection({
          priorityFieldName: "MS Priority",
        }),
      ),
    ).rejects.toThrow(
      'Azure DevOps field "MS Priority" matched multiple fields by display name.',
    );
  });
});

describe("Azure DevOps description notes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function fetchNote(description: string, format?: string) {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/_apis/wit/wiql")) {
        return jsonResponse({ workItems: [{ id: 123 }] });
      }
      if (url.includes("/_apis/wit/workitemsbatch")) {
        const body = JSON.parse(String(init?.body));
        if (body.$expand) {
          return jsonResponse({ value: [{ id: 123, relations: [] }] });
        }
        return jsonResponse({
          value: [
            {
              id: 123,
              fields: {
                "System.Title": "Investigate incident",
                "System.State": "Active",
                "System.TeamProject": "Maintenance and Support",
                "System.WorkItemType": "Task",
                "System.Description": description,
              },
              ...(format
                ? { multilineFieldsFormat: { "System.Description": format } }
                : {}),
            },
          ],
        });
      }
      return jsonResponse({ value: [] });
    });

    stubAzureFetch(withWorkItemTypeStates(fetchMock));
    const result = await fetchAzureDevOpsImportCandidates(buildConnection());
    return result.items[0]?.note;
  }

  it("converts an HTML description to markdown", async () => {
    await expect(
      fetchNote("<div><b>Steps</b></div><ul><li>Open</li><li>Save</li></ul>"),
    ).resolves.toBe("**Steps**\n\n- Open\n- Save");
  });

  it("keeps a Markdown description as written", async () => {
    await expect(
      fetchNote("**Steps**\r\n\r\n- Open <b>raw</b>", "Markdown"),
    ).resolves.toBe("**Steps**\n\n- Open <b>raw</b>");
  });
});

describe("Azure DevOps assignees in sync", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends each item's assignee by uniqueName, and none for an unassigned item", async () => {
    const fields = (
      title: string,
      workItemType: string,
      extra: Record<string, unknown> = {},
    ) => ({
      "System.Title": title,
      "System.State": "Active",
      "System.TeamProject": "Mercury",
      "System.WorkItemType": workItemType,
      ...extra,
    });
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/_apis/wit/wiql")) {
        return jsonResponse({ workItems: [{ id: 1 }, { id: 2 }, { id: 3 }] });
      }
      if (url.includes("/_apis/wit/workitemsbatch")) {
        const body = JSON.parse(String(init?.body));
        if (body.$expand) {
          return jsonResponse({
            value: [1, 2, 3].map((id) => ({ id, relations: [] })),
          });
        }
        return jsonResponse({
          value: [
            {
              id: 1,
              fields: fields("Fix login", "Task", {
                "System.AssignedTo": {
                  id: "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d",
                  displayName: "Ana Silva",
                  uniqueName: "ana@contoso.com",
                },
              }),
            },
            {
              id: 2,
              fields: fields("Ship the release", "User Story", {
                "System.AssignedTo": {
                  id: "33333333-3333-3333-3333-333333333333",
                  displayName: "Bruno Côté",
                  uniqueName: "CONTOSO\\bcote",
                },
              }),
            },
            { id: 3, fields: fields("Nobody's yet", "Task") },
          ],
        });
      }
      return jsonResponse({ value: [] });
    });
    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    const { items } = await syncAzureDevOpsConnection(buildConnection());

    const byTitle = (title: string) =>
      items.find((item) => item.title === title)!;
    expect(byTitle("Fix login")).toMatchObject({
      assignedTo: "Ana Silva",
      assignee: {
        id: "ana@contoso.com",
        displayName: "Ana Silva",
        email: "ana@contoso.com",
      },
    });
    expect(byTitle("Ship the release").assignee).toEqual({
      id: "CONTOSO\\bcote",
      displayName: "Bruno Côté",
    });
    expect(byTitle("Nobody's yet")).not.toHaveProperty("assignee");
  });
});

describe("Azure DevOps tags in sync", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("asks for System.Tags and sends each item's tags as labels, an empty list without any", async () => {
    const requestedFields: string[][] = [];
    const fields = (title: string, extra: Record<string, unknown> = {}) => ({
      "System.Title": title,
      "System.State": "Active",
      "System.TeamProject": "Mercury",
      "System.WorkItemType": "Task",
      ...extra,
    });
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/_apis/wit/wiql")) {
        return jsonResponse({ workItems: [{ id: 1 }, { id: 2 }] });
      }
      if (url.includes("/_apis/wit/workitemsbatch")) {
        const body = JSON.parse(String(init?.body));
        if (body.$expand) {
          return jsonResponse({
            value: [1, 2].map((id) => ({ id, relations: [] })),
          });
        }
        requestedFields.push(body.fields);
        return jsonResponse({
          value: [
            {
              id: 1,
              fields: fields("Fix login", {
                // As Azure DevOps sends them: "; " between tags.
                "System.Tags": "ready-for-agent; Flow-X ;  ; ready-for-agent",
              }),
            },
            { id: 2, fields: fields("Untagged") },
          ],
        });
      }
      return jsonResponse({ value: [] });
    });
    stubAzureFetch(withWorkItemTypeStates(fetchMock));

    const { items } = await syncAzureDevOpsConnection(buildConnection());

    expect(requestedFields[0]).toContain("System.Tags");
    const byTitle = (title: string) =>
      items.find((item) => item.title === title)!;
    expect(byTitle("Fix login").labels).toEqual([
      { name: "ready-for-agent" },
      { name: "Flow-X" },
    ]);
    expect(byTitle("Untagged").labels).toEqual([]);
  });
});

describe("an item refresh", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("fetches the requested id outside the assigned query and uploads its local estimate", async () => {
    const patches: unknown[] = [];
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        expect(url).not.toContain("/wiql");
        if (url.includes("/fields"))
          return jsonResponse({
            value: [
              {
                name: "Remaining Work",
                referenceName: "Microsoft.VSTS.Scheduling.RemainingWork",
              },
            ],
          });
        if (init?.method === "PATCH") {
          expect(url).toContain("/_apis/wit/workitems/42");
          patches.push(JSON.parse(String(init.body)));
          return jsonResponse({});
        }
        const body = JSON.parse(String(init?.body));
        expect(body.ids).toEqual([42]);
        return jsonResponse({
          value: [
            {
              id: 42,
              fields: {
                "System.Title": "Changed remotely",
                "System.State": "Active",
                "System.TeamProject": "Web",
                "System.WorkItemType": "Task",
                "Microsoft.VSTS.Scheduling.RemainingWork": 3,
              },
            },
          ],
        });
      },
    );
    stubAzureFetch(withWorkItemTypeStates(fetch));
    const sourceId = "https://dev.azure.com/contoso/Web/_workitems/edit/42";
    const result = await syncAzureDevOpsConnection(
      buildConnection({ remainingEstimateFieldName: "Remaining Work" }),
      [
        {
          localWorkItemId: "one",
          sourceId,
          remainingEstimateHours: 9,
          estimateSync: {
            remainingEstimateHours: { baselineValue: 3, remoteValue: 3 },
          },
        },
      ],
      { sourceIds: [sourceId] },
    );
    expect(result.items).toEqual([
      expect.objectContaining({
        sourceId,
        title: "Changed remotely",
        remainingEstimateHours: 3,
      }),
    ]);
    expect(patches).toEqual([
      [
        {
          op: "add",
          path: "/fields/Microsoft.VSTS.Scheduling.RemainingWork",
          value: 9,
        },
      ],
    ]);
    expect(result.workItemUpdates).toEqual([
      expect.objectContaining({
        localWorkItemId: "one",
        fields: {
          remainingEstimateHours: expect.objectContaining({ status: "pushed" }),
        },
      }),
    ]);
  });
});
