#!/usr/bin/env bash
# Creates only this application's directories. Never formats, partitions, or mounts a disk.
set -euo pipefail

nvme_mount="${1:-/mnt/geo-nvme}"
if [[ "$(id -u)" != 0 ]]; then
  echo "Run with sudo after mounting the NVMe: sudo bash scripts/prepare-observability-nvme.sh /mnt/geo-nvme" >&2
  exit 1
fi
if [[ "$nvme_mount" != /* ]] || ! mountpoint -q -- "$nvme_mount"; then
  echo "Refusing to create data directories: $nvme_mount is not an absolute mounted filesystem." >&2
  exit 1
fi
case "$(findmnt -n -o FSTYPE --target "$nvme_mount")" in
  ext4|xfs|btrfs) ;;
  *) echo "Use a Linux filesystem with Unix ownership (ext4, XFS or Btrfs)." >&2; exit 1 ;;
esac
data_root="$nvme_mount/geo-observability"
install -d -m 0755 "$data_root"
install -d -o 10001 -g 10001 -m 0750 "$data_root/collector" "$data_root/tempo" "$data_root/loki"
install -d -o 65534 -g 65534 -m 0750 "$data_root/prometheus"
install -d -o 472 -g 472 -m 0750 "$data_root/grafana"
findmnt --target "$nvme_mount"
df -h "$nvme_mount"
echo "Prepared $data_root. Container bind mounts refuse to create missing paths."
