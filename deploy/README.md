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

CI runs no tests: the pre-push hook (`scripts/verify-local.sh`) runs lint, unit tests and Playwright against the production images built locally with Apple `container`. CI builds the application image once on top of the content-tagged base image (`docker/base.Dockerfile`, rebuilt only when that file changes), pushes it, and deploys its `sha256:` digest. `scripts/deploy.sh` stages only `deploy/` and `scripts/`; the VPS never receives application source and never builds the app. Both app and worker use the same `APP_IMAGE` digest from `deploy/.env`.

`scripts/remote-release.sh` holds `/var/lock/arthurs-review-maintenance.lock` for the whole transaction. It pulls with the job-scoped registry token from stdin, logs out immediately, checks the OCI revision label, snapshots SQLite and the active configuration, runs migrations exactly once, then verifies internal and public `/healthz` and exact `/version` metadata before starting the worker.

Release metadata is root-only under `/var/lib/arthurs-review`:

- `current-release.env` identifies the running immutable image.
- `previous-release.env` identifies the only release eligible for manual rollback and points to its database/configuration snapshots.
- `.github/workflows/rollback.yml` refuses arbitrary image input and restores only that recorded previous release.

The first immutable deployment can automatically restore the pre-existing legacy app/config/database if it fails, but it deliberately does not expose that moving local image as a manual rollback target. `previous-release.env` becomes available after the next successful immutable deployment.

## 搜索

搜索只用 SQLite FTS5（`porter unicode61 remove_diacritics 2`），在 app 进程内完成，没有 sidecar、模型或向量。排序和分级逻辑在 `src/lib/search/`，同义词表是 `src/lib/search/synonyms.ts`。改分词器或列定义时，在 `src/lib/db/fts.ts` 修改，并加一个调用 `rebuildArticleSearchWithShadow` 的迁移。

语义 sidecar 已在迁移 014 退役（删除 `article_embedding_chunks` 和遗留的 `search.embed` job）。回滚到退役前记录的 release 仍然可行：旧的 compose 文件和 `previous-release.env` 里带着 `SEMANTIC_IMAGE`，`remote-release.sh` 会把 sidecar 一起拉起；旧数据库快照里也有向量。
