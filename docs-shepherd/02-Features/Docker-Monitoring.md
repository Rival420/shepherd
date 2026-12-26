---
tags: [feature, docker]
---

# Docker Monitoring

First-class feature. Collected by the `docker.inspect` job (see [[Job-System]]) via the local Docker socket — no exposed Docker API, no TCP.

## What is collected

### Per container
| Field | Notes |
|---|---|
| Name, ID, image (+tag), created | |
| State | running / exited / restarting / paused / dead |
| Health | healthy / unhealthy / starting / none (from HEALTHCHECK) |
| Exit code + finished_at | for exited containers |
| Restart count | restart-loop detection feeds [[Alerting]] |
| CPU % / memory usage & limit | from stats API (single sample, not streamed) |
| Ports | published ports |
| Compose project | from `com.docker.compose.project` label — used to group containers in the UI |

### Host-level
- Docker version, containers total/running, images count, volumes count
- Disk usage from `docker system df` (images, containers, volumes, build cache) — feeds the "Docker is eating my disk" alert

## Result payload shape

```json
{
  "docker_version": "27.1.1",
  "system_df": { "images_b": 5.2e9, "containers_b": 1.1e8, "volumes_b": 9.8e8, "build_cache_b": 2.0e9 },
  "containers": [
    {
      "id": "3f2a...", "name": "nginx-proxy", "image": "nginx:1.27",
      "state": "running", "health": "healthy",
      "restart_count": 0, "started_at": "...",
      "cpu_pct": 0.8, "mem_used_b": 52428800, "mem_limit_b": 268435456,
      "ports": ["0.0.0.0:80->80/tcp"], "compose_project": "proxy"
    }
  ]
}
```

## Derived signals (server-side)

| Signal | Logic | Feeds |
|---|---|---|
| Container went down | previously `running`, now not (and not manually stopped via Shepherd) | [[Alerting]] |
| Restart loop | restart_count increased ≥3 within 10 min | [[Alerting]] |
| Unhealthy | health == `unhealthy` for 2 consecutive samples | [[Alerting]] |
| State change history | any state transition stored 7 days | VPS detail timeline |

## Actions (ad-hoc jobs)

v1 keeps mutations minimal:
- `docker.restart` — restart a named container from the dashboard (confirmed + logged). See [[Security]].

Parked for later ([[Future-Ideas]]): start/stop, pull + recreate (poor man's deploy), image update detection, log tail.

## Requirements on the VPS

- Agent user in `docker` group (or root) — see [[Agent-Installation]]
- If no Docker socket: agent reports `unsupported`, and the scheduler skips Docker job types for agents whose reported capabilities lack `docker` (re-detected on every check-in, so installing Docker later just works); UI hides the Docker panel

Related: [[Job-System]] · [[Alerting]] · [[Agent]]
