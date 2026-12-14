# Durable operation receipts

An operation ID lets a client check whether a previous write was applied after a lost reply, a disconnect, or an MCP server restart. Use it for writes that must happen once, such as creating a document or importing database rows.

## Configure storage

Set `AFFINE_OPERATION_DIR` to an absolute path on a local POSIX filesystem that supports atomic links, renames, and directory synchronization. The directory must belong to the MCP server's account and have mode `0700`. The server creates it if it is missing. Run processes that should share receipts against the same directory and preserve the directory across restarts. For a container, use persistent local storage owned by the container's runtime account.

Each operation ID belongs to the current caller and AFFiNE connection. The connection includes custom upstream headers such as tenant selectors. Changing credentials or header values can produce a separate scope. Keep routing headers stable across retries and restarts. Before upgrading a deployment that used custom headers, reconcile outstanding operation IDs with the original server. A different caller's operation ID returns `unknown`. An operation ID is an opaque identifier, so use a randomly generated UUID and keep credentials or document content out of it.

## Submit a write and recover its receipt

1. Check the write tool's input schema for `operationId` and generate a new UUID for the intended write.
2. Include the UUID with the apply call. Omit it from dry runs and from canvas previews. When changing a request, assign the revised write a fresh ID after reconciling any earlier attempt.
3. If the reply is lost, call `get_operation_status` with the same ID and caller identity. The `essentials` profile includes this lookup. Workspace or document access restrictions can hide it. An identical retry with the original arguments and operation ID then returns the stored receipt when available.

| State | Meaning and next action |
| --- | --- |
| `applied` | The write returned a successful result. Read the receipt for available AFFiNE IDs and the revision, then use the appropriate read tool to see current content. |
| `in_progress` | The process serving the lookup is still handling the original call. Check again after it finishes. |
| `not_applied` | The server confirmed that the previous request was rejected before writing. Resolve the rejection and submit the write with a new ID. |
| `uncertain` | The original write might have run, returned an unverified result, or still be running in another process. Inspect the target in AFFiNE. Reusing the ID cannot restart the write. |
| `unknown` | This store has no record for the ID in the current scope. Verify the caller and store before drawing any conclusion about the write. |

Repeating a completed write with identical inputs returns `operation_already_applied` and its recorded receipt. An identical request for an ID marked `not_applied` returns `operation_not_applied`. An ID with a different payload or tool returns `operation_id_conflict` without calling AFFiNE. The first successful response still contains the usual tool result and adds its operation receipt, including when the client requests a minimal response.

The local files contain timestamps, a request fingerprint, the tool name, the execution state, and selected AFFiNE identifiers and revision from the result. The store omits the original tool arguments, result body, and credentials. It does not store content snapshots or support restoring content. Use the document snapshot tools for reversible document changes if they are available.

The store has a fixed capacity and does not expire records. When it refuses a new record because capacity is exhausted, stop the processes sharing the directory before switching new operations to a new location. Keep the previous directory available for recovery and check previously issued IDs against their original store. Deleting a record or losing the storage removes the evidence needed to block a replay.

If this server cannot confirm the final outcome, check the AFFiNE target with the relevant read tool before taking further action. For document writes that support `expectedRevision`, compare it to the current revision and reconcile any change before submitting a follow-up write.
