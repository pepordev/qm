# Kubernetes sandboxes

`SANDBOX_BACKEND=kubernetes` runs each agent computer as a pod in a dedicated namespace of
the cluster core runs in. Every writable scope (a person, room or project) gets one pod and
one PersistentVolumeClaim for its home directory; scratch sandboxes get a size-limited
`emptyDir`, an `activeDeadlineSeconds` bound, and keep nothing.

Core talks to the Kubernetes API through `@kubernetes/client-node` with a namespace-scoped
service account. Commands run through the `pods/exec` subresource, so sandbox pods expose no
network listener. The exec argv is a fixed wrapper; command text, environment values and file
contents travel on the exec stdin stream, so they do not appear in API server audit logs that
record request URLs.

## Isolation

Sandbox pods are unprivileged: no privilege escalation, every capability dropped,
`RuntimeDefault` seccomp, no service-account token, no service links, and by default a user
namespace (`hostUsers: false`, so root in the container is unprivileged on the node). They
run as root inside the container (QM's image uses `HOME=/root`), which is compatible with Pod
Security `baseline`, not `restricted`.

They still share the node kernel. For untrusted code, set a VM-isolated RuntimeClass (for
example Kata through AKS Pod Sandboxing) and dedicated nodes with a node selector and
tolerations. Core warns at startup when no RuntimeClass is set.

The Helm chart also renders:

- a `ValidatingAdmissionPolicy` that applies only to pods created by core's sandbox service
  account and denies host namespaces, host ports, volumes other than `emptyDir` and PVCs,
  service-account tokens, privilege or added capabilities, images outside the configured
  repository, and (when configured) a missing RuntimeClass or user namespace. If core's
  credentials leak, they cannot be used to start a privileged pod in the sandbox namespace;
- a `ResourceQuota` capping pods, claims, storage, CPU and memory in the namespace;
- a NetworkPolicy: no inbound traffic, and outbound only to cluster DNS, to core, and to the
  internet outside the configured private ranges. Link-local (cloud metadata) and CGNAT
  ranges are always excluded.

NetworkPolicy is only enforced when the cluster's CNI implements it (Azure CNI with Cilium or
Calico, for example). It is a static guard: there is no per-turn egress allowlist, and the
backend reports `egressEnforcement: none`.

## Persistence

| Location                                                      | Survives pod replacement |
| ------------------------------------------------------------- | ------------------------ |
| `/root` (home claim: workspace, dotfiles, `~/.local`, caches) | yes                      |
| everything else (`/usr/local`, `/opt`, system packages)       | no, reset to the image   |
| process-session records (`~/.agent-proc`, an `emptyDir`)      | no, cleared on restart   |
| running processes, `/tmp`                                     | no                       |

Install shared tools in the image. Per-scope tools persist when they install under `/root`.

Idle pods are stopped: every five minutes core parks pods whose scope has had no command for
`KUBERNETES_SANDBOX_IDLE_STOP_SEC` (default 900; `0` falls back to `DEEP_IDLE_MACHINE_MS`). A
running command refreshes the scope's activity every minute, and pods with running background
jobs are never parked. The home claim stays, so the next turn starts a fresh pod on the same
home.

A pod is replaced when it dies, when the idle reaper parks it, and when the sandbox
configuration (image, RuntimeClass, resources, scheduling, user namespace) changes. Each
distinct configuration gets a monotonically increasing epoch stored in Postgres; a pod is
replaced only by a newer epoch, so during a rolling deploy the old core replica keeps using
pods the new replica created instead of replacing them back. Replacement is deferred while
the pod has running background jobs. Parked scopes keep their claim, and the next turn mounts
it into a fresh pod. `destroyScope` deletes both pod and claim.

Home claims use the configured StorageClass. A class with `reclaimPolicy: Retain` keeps the
disk after `destroyScope` deletes the claim; use one only if something else cleans those
volumes up.

## Configuration

| Variable                                | Default          |                                                                                     |
| --------------------------------------- | ---------------- | ----------------------------------------------------------------------------------- |
| `KUBERNETES_SANDBOX_IMAGE`              | required         | Sandbox image; prefer a digest                                                      |
| `KUBERNETES_SANDBOX_NAMESPACE`          | `qm-sandboxes`   | Must exist; core needs the RBAC below in it                                         |
| `KUBERNETES_SANDBOX_STORAGE_CLASS`      | cluster default  | StorageClass of home claims                                                         |
| `KUBERNETES_SANDBOX_STORAGE_SIZE`       | `10Gi`           | Size of each home claim                                                             |
| `KUBERNETES_SANDBOX_CPUS`               | `1`              | CPU request and limit                                                               |
| `KUBERNETES_SANDBOX_MEMORY_MB`          | `2048`           | Memory request and limit                                                            |
| `KUBERNETES_SANDBOX_EPHEMERAL_STORAGE`  | `4Gi`            | Ephemeral-storage limit; scratch home size                                          |
| `KUBERNETES_SANDBOX_RUNTIME_CLASS`      | none             | e.g. a Kata RuntimeClass                                                            |
| `KUBERNETES_SANDBOX_NODE_SELECTOR`      | none             | JSON object of labels                                                               |
| `KUBERNETES_SANDBOX_TOLERATIONS`        | none             | JSON array of tolerations                                                           |
| `KUBERNETES_SANDBOX_IMAGE_PULL_SECRETS` | none             | Comma-separated secret names in the sandbox namespace                               |
| `KUBERNETES_SANDBOX_USER_NAMESPACE`     | `true`           | Run pods with `hostUsers: false`                                                    |
| `KUBERNETES_SANDBOX_API_URL`            | `PUBLIC_API_URL` | Address sandboxes use to reach core (`$AGENT_API_URL`)                              |
| `KUBERNETES_SANDBOX_NAME_PREFIX`        | `qm`             | Prefix of pod and claim names (at most 7 characters)                                |
| `KUBERNETES_SANDBOX_READY_TIMEOUT_SEC`  | `180`            | How long a new pod may take to become ready                                         |
| `KUBERNETES_SANDBOX_IDLE_STOP_SEC`      | `900`            | Stop a pod after this long without commands; `0` leaves only `DEEP_IDLE_MACHINE_MS` |

Core uses its in-cluster service account when `KUBERNETES_SERVICE_HOST` is set, otherwise
the default kubeconfig (useful for local development against a test cluster).

Core needs, in the sandbox namespace only: `pods` (get, list, create, delete), `pods/exec`
(create, get) and `persistentvolumeclaims` (get, create, delete).

`KUBERNETES_SANDBOX_API_URL` only changes the address handed to this backend's sandboxes
(and its file-staging URLs); OAuth callbacks, links and other backends keep using
`PUBLIC_API_URL`. The Helm chart points it at core's in-cluster Service, which the sandbox
NetworkPolicy allows.

User namespaces need Kubernetes 1.33 or later, a container runtime and kernel that support
idmapped mounts (containerd 2 and Linux 6.3 or later), and a filesystem for the home claim
that supports them (ext4 and xfs do). Set `KUBERNETES_SANDBOX_USER_NAMESPACE=false` where
that is not available.

## Helm

```yaml
kubernetesSandbox:
  enabled: true
  image: registry.example.com/qm/sandbox@sha256:...
  storage:
    storageClassName: managed-csi
    size: 20Gi
  runtimeClassName: kata-vm-isolation
  nodeSelector: { agentpool: sandbox }
  tolerations:
    - { key: sandbox, operator: Exists, effect: NoSchedule }
  imagePullSecrets: [regcred]
```

The chart creates the namespace (kept on uninstall, so home claims survive), the service
account, Role, RoleBinding, admission policy, quota and NetworkPolicy, and wires core's
environment. It refuses `default` and `kube-*` namespaces and the `privileged` Pod Security
level. Reusing an existing namespace (`createNamespace: false`) needs
`allowExistingNamespace: true`, since core gets pod and exec rights there. See
`deploy/helm/values.yaml` for every option.

## Building the image

Any image with `sh`, `setsid`, `mktemp`, `dd`, `head`, `tar` and `sleep` works. QM's agent
computer image is the base built from `fly/Dockerfile`; the `local/Dockerfile` daemon layer
is not needed because nothing listens in the pod.
