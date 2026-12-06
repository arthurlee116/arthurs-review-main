# Production network topology

The production edge deliberately keeps HAProxy because one public TLS port serves both the blog and Xray.

```text
Internet :80  -> HAProxy -> 308 HTTPS redirect
Internet :443 -> HAProxy TCP/SNI
  blog.leesaitool.com        -> Caddy 127.0.0.1:8444 -> app:3000
  studio.blog.leesaitool.com -> Caddy 127.0.0.1:8444 -> app:3000
  www.bing.com / default     -> Xray 127.0.0.1:9443
Internet :443/udp -> closed (hysteria-final retired 2026-12-06)
```

HAProxy sends PROXY v2 only to Caddy. Caddy accepts it solely through its loopback-published port and overwrites upstream client-IP headers from the resulting peer address. The Xray backends do not receive PROXY protocol.

HTTP/3 is deliberately off. Caddy serves `h1 h2` only and both sites send `Alt-Svc: clear` so browsers drop the old `h3=":8443"` advertisement. Caddy access logs (Nov 2026) showed a mainland China Unicom iPhone on HTTP/3 getting a median of 37 KB/s, while mainland HTTP/2 clients got 150–340 KB/s. UDP to this IP is throttled because Hysteria owns UDP 443, and QUIC's userspace congestion control does not use the kernel's BBR. The topology preflight fails if Caddy publishes any UDP port again. Recreating Caddy (`up -d --no-deps --force-recreate caddy`) is required to drop the old port mapping; then `ufw delete allow 8443/udp`.

The current VPS runs Ubuntu 26.04 LTS. `scripts/server-bootstrap.sh` also supports Debian and CentOS Stream 9, installs Docker from Docker's official repository, and selects `crond` or `cron` accordingly. On CentOS it adds the public port rules only when `firewalld` is already active; otherwise the provider firewall must allow SSH, and TCP 80 and 443.

HAProxy is installed as the `haproxy` Debian package from Vincent Bernat's `haproxy-3.4` PPA for Ubuntu `resolute` (3.4.6 as of 2026-10-04). The repository key is `/etc/apt/keyrings/haproxy-3.4.asc`, fingerprint `3D653970FBAB0A890E4E4E9A0F14D8B0CF4EFE96`; the source is `/etc/apt/sources.list.d/haproxy-3.4.sources`. `/etc/apt/preferences.d/haproxy-34` restricts that PPA to the HAProxy package. Routine updates can use `apt-get install --only-upgrade haproxy`; do not run a host-wide upgrade as part of blog maintenance.

Caddy runs 2.11.7 from the official GitHub release. Its official container tag was not yet published on 2026-10-04, so Compose pins the 2.11.6 Alpine image by digest and mounts the verified 2.11.7 binary read-only over `/usr/bin/caddy`. Before first deployment on a new VPS, run `bash scripts/install-caddy-binary.sh` as root. The installer pins the archive SHA-256, checks the executable version, and refuses to overwrite a differing installed binary. `/opt/arthurs-review-runtime/caddy/2.11.7/caddy` lives outside the release directories so deployment staging cannot delete it; Compose refuses to start if it is missing. Once the official 2.11.7 image is available, pin its digest and remove the binary mount and installer.

`xray-443.service`, its config, certificates, protocol, firewall rules, and port are external production assets. Deployments hash and verify them before and after but never stop, restart, enable, disable, rewrite, or repair them.

The canonical HAProxy configuration is `deploy/haproxy.cfg`; `scripts/install-haproxy-config.sh` validates, reloads, health-checks, and restores the previous file on failure. `scripts/production-topology-preflight.sh` is the read-only topology and Xray-integrity gate.

## Studio mTLS

`https://studio.blog.leesaitool.com` requires a client certificate signed by `deploy/studio-client-ca.pem` before Caddy forwards any HTTP request. The public host returns `404` for both `/studio` and `/studio/*`, so the password form is not exposed there.

The CA and client identity are ECDSA P-384 (`Arthur Blog Studio Client CA P-384` / `Arthur Blog Studio Mac P-384`, rotated 2026-12-06 off P-256 after the NSA's post-quantum advisory). Studio also accepts only the `x25519mlkem768` hybrid key exchange; browsers without ML-KEM cannot open it.

The committed PEM contains only the public CA certificate. The CA private key and the `Arthur Blog Studio Mac P-384` client private key live only in Arthur's Login Keychain, are marked non-extractable, and must never be copied to the VPS, the repository, GitHub Secrets, or a backup archive. Caddy receives only the public CA through a read-only bind mount.

The client certificate is valid for 825 days. Rotate before expiry by creating a new CA and client identity on the Mac, replacing the public PEM, deploying it, verifying the new identity, and only then deleting the old Keychain identities. If the Mac is lost or compromised, replace the entire CA and client pair; no server-side private material needs recovery.

## Post-quantum posture (2026-12)

After the December 2026 NSA advisory (256-bit elliptic curves suspect; ML-KEM/ML-DSA, with RSA-3072/P-384 as interim), the VPS keeps no 256-bit ECC on any path we control:

- **Public TLS**: Caddy's global `key_type p384` (Let's Encrypt chain YE1 → Root YE → ISRG Root X2 is P-384 throughout). The blog still accepts classical key exchange for old browsers; studio is `x25519mlkem768` only. Changing `key_type` does not touch an existing certificate: move `/data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/<host>` aside and restart Caddy to reissue.
- **Human SSH**: `sshd-pq.service`, OpenSSH 10.6p2 built from source into `/opt/openssh-10.6p2` (config `/etc/ssh-pq/sshd_config`, source and verified tarball in `/usr/local/src/openssh`). Port 2222, ufw-allowed on `tailscale0` only. Host key, user keys and CA signatures are `ssh-mldsa44-ed25519`; key exchange is `mlkem768x25519-sha256` only. Ubuntu does not patch this build: when OpenSSH ships a release, rebuild it (verify the SHA-256 from the release notes and Damien Miller's GPG signature), `make install-nokeys`, `systemctl restart sshd-pq`.
- **CI SSH**: the distro `ssh.service` on :22, reachable only over Tailscale (ufw allows :22 on `tailscale0` only; public :22 is closed). Runners join the tailnet as an ephemeral `tag:ci` node via workload identity federation (repo variables `TS_OAUTH_CLIENT_ID` / `TS_AUDIENCE`, no long-lived Tailscale secret); the tailnet policy lets `tag:ci` reach `vps-kl:22` and nothing else. sshd is restricted by `/etc/ssh/sshd_config.d/10-post-quantum.conf` to PQ key exchange (`mlkem768x25519`/`sntrup761x25519`), the RSA-3072 host key, and RSA user keys of at least 3072 bits. GitHub runners ship OpenSSH 9.6, which has no ML-DSA, so `DEPLOY_SSH_PRIVATE_KEY` is RSA-4096. The workflows pin the RSA host key. Move CI to an ML-DSA key once runners carry OpenSSH 10.6+.
- **Xray Reality** (`xray-443.service`, Xray 26.11.9 from the official release, SHA-256 checked; the old binary is `/usr/local/bin/xray-26.3.27`): the core rejects ClientHellos without an `X25519MLKEM768` key share, and VLESS Encryption (`mlkem768x25519plus`, ML-KEM-768 server authentication) runs inside Reality, so both key agreement and server authentication are post-quantum. Clients need ML-KEM in their ClientHello (mihomo: `support-x25519mlkem768: true`) and VLESS Encryption (mihomo, Xray-core clients, Hiddify 5.x). Shadowrocket and upstream sing-box were reported failing against Xray ≥26.9.8. Reality's ML-DSA-65 (`mldsa65Seed`) is off: it needs a target with an RSA certificate, and `www.bing.com` serves ECDSA. Credentials were rotated with the upgrade. The config is `root:nogroup 0640` because the unit runs as `nobody`.
- **Hysteria**: retired 2026-12-06 (its certificate had expired on 2026-06-29 and no client had connected for weeks). `hysteria-final.service` is disabled, UDP 443 is closed, the files are archived in `/root/hysteria-retired-20261206.tgz`.
- **Off-site backups**: `backup.yml` encrypts each archive with age 1.4 to the hybrid ML-KEM-768+X25519 recipient in `deploy/backup-age-recipient.txt` before upload; GitHub only ever holds ciphertext. The identity is only in Arthur's Mac Keychain (generic password `arthurs-review-backup-age`); keep an offline copy, or the artifacts are unrecoverable. Decrypt: `age -d -i <(security find-generic-password -s arthurs-review-backup-age -w) -o backup.tar.gz production-backup.tar.gz.age`. The VPS's own 30-day backups stay unencrypted on its disk.
- **Not covered**: Tailscale (WireGuard Noise IK, Curve25519) has no post-quantum mode and no pre-shared-key option. Treat it as reachability, not a security layer: SSH inside it carries its own ML-KEM key exchange and ML-DSA authentication.

## Immutable releases and rollback

CI runs no tests: the pre-push hook (`scripts/verify-local.sh`) runs lint, unit tests, pytest and Playwright against the production images built locally with Apple `container`. CI builds the application image once on top of the content-tagged base image (`docker/base.Dockerfile`, rebuilt only when that file changes), pushes it, and deploys its `sha256:` digest. The semantic image is likewise reused until `semantic/` changes. `scripts/deploy.sh` stages only `deploy/` and `scripts/`; the VPS never receives application source and never builds the app. Both app and worker use the same `APP_IMAGE` digest from `deploy/.env`.

`scripts/remote-release.sh` holds `/var/lock/arthurs-review-maintenance.lock` for the whole transaction. It pulls with the job-scoped registry token from stdin, logs out immediately, checks the OCI revision label, snapshots SQLite and the active configuration, runs migrations exactly once, then verifies internal and public `/healthz` and exact `/version` metadata before starting the worker.

Release metadata is root-only under `/var/lib/arthurs-review`:

- `current-release.env` identifies the running immutable image.
- `previous-release.env` identifies the only release eligible for manual rollback and points to its database/configuration snapshots.
- `.github/workflows/rollback.yml` refuses arbitrary image input and restores only that recorded previous release.

The first immutable deployment can automatically restore the pre-existing legacy app/config/database if it fails, but it deliberately does not expose that moving local image as a manual rollback target. `previous-release.env` becomes available after the next successful immutable deployment.

## 语义搜索 sidecar

语义搜索使用单个内网 ONNX sidecar。默认 embedding 是 `ibm-granite/granite-embedding-97m-multilingual-r2`（Apache-2.0，384 维，固定 revision），与 app 一样必须用 GHCR immutable digest 部署；sidecar 没有宿主机端口，也不允许运行期下载模型。模型 artifact、revision 和 SHA-256 在 `semantic/models.lock.json` 固定。

默认 `SEMANTIC_RERANK_ENABLED=1`。冻结配置后的 held-out benchmark 中，mMARCO 将 MRR@10 从 0.8272 提到 0.8557（+0.0285），Hit@10 保持 0.9877，单核 p95 为 4.78 秒，因此通过预设门槛。紧急内存止血时可设为 `0`；此时 sidecar 不加载 reranker，查询保留 RRF 顺序。

发布与翻译会在同一 SQLite 事务写入 durable `search.embed` job，worker 成功推理后才原子替换对应 revision 的向量。首次部署或模型 revision 变化后执行：

```bash
rtk docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec worker pnpm search:backfill
```

可用 `--force` 重建当前所有 published revisions。向量只是派生数据，数据库和 Markdown 仍是事实来源；不要把 backfill 当备份。

健康检查：

```bash
rtk docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec semantic \
  python -c 'import json,urllib.request; print(json.load(urllib.request.urlopen("http://127.0.0.1:8090/healthz")))'
```

`embedding.id/revision/dimension` 必须与 app、worker 环境一致。查询 embedding 超时、HTTP 错误、响应损坏或 identity 不匹配时，页面自动退回原有 FTS5；reranker 单独失败时保留 RRF 顺序。日志只有 request ID、操作、batch、token 数、耗时和状态，不记录查询或正文。

隔离实测中，1 vCPU 上按生产默认同时常驻 Granite 与 reranker，对 500 篇、5,230 chunks 的完整索引用时 29 分 23 秒，sidecar 峰值 681.4 MiB、cgroup swap 0；关闭 reranker 的索引跑次为 13 分 42 秒、峰值 406 MiB。两者都依赖 batch 4、关闭 ORT CPU arena/memory pattern/prepacking、`MALLOC_ARENA_MAX=1` 和推理后 `malloc_trim(0)`；删掉这些约束会在 1.2 GiB 容器限制下 OOM。

宿主机可以配置 swap 作为瞬时压力的安全网，但它不能替代资源验收：同时看 `memory.current`、`memory.peak`、`memory.swap.current` 和 `memory.swap.peak`。如果索引持续依赖大量 swap 或超过 30 分钟，应当判定配置失败，而不是把换页藏起来。

回滚必须同时恢复 `APP_IMAGE`、`SEMANTIC_IMAGE`、数据库快照和对应配置；`remote-release.sh` 已把两个 image digest 写入 current/previous release metadata。若只需紧急止血，可先停 semantic：读者搜索会降级为 FTS5，但发布产生的 embed jobs 会重试，恢复 sidecar 后再处理。不要删除旧向量来“修复”故障。
