# XJJ ASCII Probe

This is a clean NodeGet Dashboard extension package.

## What it contains

- A global ASCII status page.
- A per-node ASCII details page.
- NodeGet JSON-RPC calls against the same Dashboard/Server origin.
- No bundled backend URL, token, IP address, password, or deployment secret.

## Required permissions

The extension requests read-only monitoring permissions:

- Static CPU/system/GPU read
- Dynamic monitoring summary read
- Dynamic network read
- Agent UUID list read
- Ping and TCP ping task result read
- Metadata KV read

## Data source

The extension uses the token that NodeGet Dashboard creates during installation.
It reads live NodeGet data from the current Server and only displays routes that
already exist in NodeGet task results.
