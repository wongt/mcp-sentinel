# mcp-sentinel

A meta [MCP](https://modelcontextprotocol.io) server that provides composite infrastructure health checks. Queries Proxmox, Docker Swarm, Storj, Pi-hole, and Ollama in parallel and returns pre-formatted reports.

Designed for small LLMs (9B and below) that struggle to synthesize multiple tool responses.

## Tools

| Tool | Description | Token Cost |
|------|-------------|------------|
| `health_check` | Full health check across all 5 systems | ~300 tokens |
| `quick_status` | One-line OK/FAIL for each system | ~50 tokens |

## Configuration

All credentials are passed via environment variables:

| Variable | Required | Description |
|----------|----------|-------------|
| `PVE_HOST` | | Proxmox host IP |
| `PVE_TOKEN_ID` | | API token ID |
| `PVE_TOKEN_SECRET` | | API token secret |
| `SWARM_LEADER` | | Docker Swarm leader IP (requires Docker API on :2375) |
| `STORJ_NODES` | | JSON array of Storj node configs |
| `PIHOLE_URL` | | Pi-hole URL |
| `PIHOLE_PASSWORD` | | Pi-hole admin password |
| `OLLAMA_URL` | | Ollama API URL (default: http://localhost:11434) |

Non-configured services are skipped with ⏭️.

## Installation

```bash
git clone https://github.com/wongt/mcp-sentinel.git
cd mcp-sentinel && npm install
```

## License

MIT
