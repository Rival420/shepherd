---
tags: [feature, metrics]
---

# Monitoring & Metrics

Collected by the `metrics.collect` job (see [[Job-System]]), default every 60 s.

## Collected metrics

### System
| Metric | Fields |
|---|---|
| CPU | overall %, per-core %, load avg (1/5/15), steal % (matters on VPSes!) |
| Memory | total, used, available, swap total/used |
| Uptime | boot time, seconds up |
| Processes | count, top 5 by CPU and by memory (name, pid, %) |

### Disk
| Metric | Fields |
|---|---|
| Usage per mount | mount, fs type, total, used, % used |
| I/O | read/write bytes-per-sec (delta since last sample) |
| Inodes | % used per mount (silent killer on small VPSes) |

Pseudo-filesystems (tmpfs, overlay, squashfs) are excluded by default.

### Network
| Metric | Fields |
|---|---|
| Throughput | rx/tx bytes-per-sec per interface (delta) |
| Totals | rx/tx bytes since boot |

## Result payload shape

```json
{
  "cpu": { "percent": 12.4, "per_core": [8.1, 16.7], "load": [0.4, 0.3, 0.2], "steal": 0.5 },
  "memory": { "total": 2048532480, "used": 1240382720, "available": 71...., "swap_total": 0, "swap_used": 0 },
  "disks": [ { "mount": "/", "fs": "ext4", "total": 41843..., "used": 30122..., "used_pct": 72.0, "inodes_pct": 14.2 } ],
  "disk_io": { "read_bps": 1024, "write_bps": 40960 },
  "net": [ { "iface": "eth0", "rx_bps": 1200, "tx_bps": 5400 } ],
  "uptime_s": 1234567,
  "top_procs": { "cpu": [...], "mem": [...] }
}
```

(Authoritative schema lives in `schema/metrics.collect.json` once code exists; this doc must be kept in sync per [[Documentation-Rules]].)

## Storage & downsampling

- Raw samples: kept 48 h
- After 48 h: downsampled to 5-min averages (min/max preserved for CPU and disk %)
- Dropped after 30 days
- Latest sample doubles as the agent's **snapshot** for the fleet overview page

See [[Database-Schema]] for tables, [[Server]] for retention config.

## Dashboard views

- **Fleet overview:** one row per VPS — status dot, CPU, mem, worst disk %, pending updates count, containers up/total
- **VPS detail:** time-series charts (CPU+steal, mem, worst disk, load) with 48h / 7d / 30d range tabs (7d/30d served from `metrics_5m`, mapped onto the same point shape)
- Thresholds feeding [[Alerting]] are drawn on the charts

Related: [[Job-System]] · [[Alerting]] · [[Database-Schema]]
