# Memory MCP storage

New installations store the graph in `mcp-data/memory-mcp/memory.jsonl` under the active Ave home. Ave supplies the absolute path through `MEMORY_FILE_PATH`. If the file is missing, the first read returns an empty graph.

## Before updating from 2026.1.27

An ordinary marketplace update pauses for review. The server settings change even though the npm package stays at `@modelcontextprotocol/server-memory@2026.1.26`. Leave the update pending until you are ready to use the new file. If you manage required packages, arrange the transfer before enforcing this version because a required update can skip individual review.

1. Confirm which graph your current Memory server uses. Keep a record of a few known entities and relations for verification. Stop Memory before copying files.
2. Keep a backup of the original graph. The [pinned server](https://github.com/modelcontextprotocol/servers/blob/2026.1.26/src/memory/index.ts) defaults to `memory.jsonl` beside its installed server script, often inside an npm cache. A configured path can point elsewhere. Setting the new path skips the server’s legacy `memory.json` migration. If you see multiple candidates, only an older file, or cannot verify ownership, defer the update.
3. In the same Ave profile, copy the verified JSONL file to the package’s existing data folder as `memory.jsonl`. Keep the source intact. If the folder is missing, the destination already exists, or you need to combine graphs, stop and resolve that first. Never overwrite or concatenate graphs.
4. Review the new `MEMORY_FILE_PATH=$DATA_DIR/memory.jsonl` setting and approve the update. Check the known entities and relations with `read_graph` before making changes. If they are missing, stop Memory and check the selected profile and file.

The package does not search caches, copy data or remove old files. To keep the current graph in its original location, leave the current package installed and decline the update.
