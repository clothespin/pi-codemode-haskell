/*
 * FreeBSD jail broker for pi-codemode-haskell.
 *
 * Install root-owned and mode 4555 only via scripts/install-freebsd-broker.sh.
 * The broker accepts only a random hexadecimal session ID and two caller-owned
 * source files. It builds a root-owned jail root from fixed read-only host
 * system trees, stages the source read-only, starts a no-network jail with a
 * dedicated execution UID/GID, and cleans up mounts and files afterwards.
 */
#define _WITH_GETLINE
#include <sys/param.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <sys/jail.h>
#include <sys/mount.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define PREFIX "/var/lib/pi-codemode"
#define RUNNER PREFIX "/runner"
#define TEMPLATE_ETC PREFIX "/etc"
#define STORE_HOST PREFIX "/store"
#define STORE_JAIL "/opt/pi-codemode/store"
#define SESSIONS "/var/run/pi-codemode-sessions"
#define EXEC_USER "pi-codemode"
#define MAX_ID 64
#define MAX_MOUNTS 32

static volatile sig_atomic_t stop_signal = 0;
static volatile sig_atomic_t child_pid = -1;

static int fail(const char *what) {
    fprintf(stderr, "sandbox: %s: %s\n", what, strerror(errno));
    return 125;
}

#define FAIL_GOTO(what) do { fprintf(stderr, "sandbox: %s: %s\n", (what), strerror(errno)); goto cleanup; } while (0)

static int valid_id(const char *id) {
    size_t n = strlen(id);
    if (n < 16 || n >= MAX_ID) return 0;
    for (size_t i = 0; i < n; ++i) {
        if (!((id[i] >= '0' && id[i] <= '9') || (id[i] >= 'a' && id[i] <= 'f') ||
              (id[i] >= 'A' && id[i] <= 'F'))) return 0;
    }
    return 1;
}

static int owned_regular(const char *path, uid_t uid) {
    struct stat st;
    if (lstat(path, &st) != 0 || !S_ISREG(st.st_mode) || st.st_uid != uid || st.st_nlink != 1 ||
        (st.st_mode & (S_IWGRP | S_IWOTH)) || st.st_size <= 0 || st.st_size > (256 * 1024)) {
        errno = EPERM;
        return 0;
    }
    return 1;
}

static int copy_file(const char *source, const char *destination, mode_t mode, uid_t owner, gid_t group) {
    int input = -1, output = -1;
    char buffer[65536];
    ssize_t count;
    input = open(source, O_RDONLY | O_NOFOLLOW);
    if (input < 0) return -1;
    output = open(destination, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
    if (output < 0) goto error;
    while ((count = read(input, buffer, sizeof buffer)) > 0) {
        ssize_t offset = 0;
        while (offset < count) {
            ssize_t written = write(output, buffer + offset, (size_t)(count - offset));
            if (written <= 0) goto error;
            offset += written;
        }
    }
    if (count < 0) goto error;
    if (fchown(output, owner, group) != 0 || fchmod(output, mode) != 0) goto error;
    close(input); close(output);
    return 0;
error:
    { int saved = errno; if (input >= 0) close(input); if (output >= 0) close(output); unlink(destination); errno = saved; }
    return -1;
}

static int make_dir(const char *path, mode_t mode) {
    if (mkdir(path, mode) == 0) return 0;
    if (errno == EEXIST) {
        struct stat st;
        if (lstat(path, &st) == 0 && S_ISDIR(st.st_mode)) return 0;
        errno = EEXIST;
    }
    return -1;
}

static int remove_tree(const char *path) {
    struct stat st;
    if (lstat(path, &st) != 0) return errno == ENOENT ? 0 : -1;
    if (!S_ISDIR(st.st_mode)) return unlink(path) == 0 ? 0 : -1;
    DIR *dir = opendir(path);
    if (!dir) return -1;
    struct dirent *entry;
    int rc = 0;
    while ((entry = readdir(dir)) != NULL) {
        if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
        char child[PATH_MAX];
        if (snprintf(child, sizeof child, "%s/%s", path, entry->d_name) >= (int)sizeof child) { errno = ENAMETOOLONG; rc = -1; break; }
        if (remove_tree(child) != 0) { rc = -1; break; }
    }
    int saved = errno;
    closedir(dir);
    if (rc != 0) { errno = saved; return -1; }
    return rmdir(path) == 0 ? 0 : -1;
}

struct mount_entry {
    char target[PATH_MAX];
};

static struct mount_entry mounts[MAX_MOUNTS];
static int mount_count = 0;

static int nmount_pair(const char *fstype, const char *from, const char *target, int flags, const char *ruleset) {
    struct iovec iov[10];
    unsigned int n = 0;
    const char *keys[5];
    const char *vals[5];
    int count = 0;
    keys[count] = "fstype"; vals[count++] = fstype;
    keys[count] = "from"; vals[count++] = from;
    keys[count] = "fspath"; vals[count++] = target;
    if (ruleset) { keys[count] = "ruleset"; vals[count++] = ruleset; }
    for (int i = 0; i < count; ++i) {
        iov[n].iov_base = (void *)keys[i];
        iov[n].iov_len = strlen(keys[i]) + 1;
        ++n;
        iov[n].iov_base = (void *)vals[i];
        iov[n].iov_len = strlen(vals[i]) + 1;
        ++n;
    }
    return nmount(iov, n, flags);
}

static int register_mount(const char *target) {
    if (mount_count >= MAX_MOUNTS) { errno = ENOMEM; return -1; }
    if (strlen(target) >= sizeof mounts[0].target) { errno = ENAMETOOLONG; return -1; }
    strcpy(mounts[mount_count].target, target);
    ++mount_count;
    return 0;
}

static int mount_nullfs(const char *source, const char *target, int readonly) {
    int flags = readonly ? (MNT_RDONLY | MNT_NOSUID) : (MNT_NOSUID | MNT_NOEXEC);
    if (nmount_pair("nullfs", source, target, flags, NULL) != 0) {
        fprintf(stderr, "sandbox: nullfs %s -> %s: %s\n", source, target, strerror(errno));
        return -1;
    }
    return register_mount(target);
}

static int mount_devfs(const char *target) {
    if (nmount_pair("devfs", "devfs", target, 0, "4") != 0) {
        fprintf(stderr, "sandbox: devfs -> %s: %s\n", target, strerror(errno));
        return -1;
    }
    return register_mount(target);
}

static void cleanup_mounts(void) {
    while (mount_count > 0) {
        --mount_count;
        (void)unmount(mounts[mount_count].target, 0);
    }
}

static int create_jail(const char *name, const char *root) {
    struct iovec values[20];
    int i = 0;
    char hostname[96];
    snprintf(hostname, sizeof hostname, "pi-%s", name);
#define JSTR(k, v) do { values[i++] = (struct iovec){.iov_base = (void *)(k), .iov_len = sizeof(k)}; \
    values[i++] = (struct iovec){.iov_base = (void *)(v), .iov_len = strlen(v) + 1}; } while (0)
    JSTR("name", name);
    JSTR("path", root);
    JSTR("host.hostname", hostname);
    values[i++] = (struct iovec){.iov_base = "persist", .iov_len = 8};
    values[i++] = (struct iovec){.iov_base = NULL, .iov_len = 0};
#undef JSTR
    return jail_set(values, i, JAIL_CREATE);
}

static void on_signal(int sig) {
    stop_signal = sig;
}

int main(int argc, char **argv) {
    if (argc != 4 || geteuid() != 0 || getuid() == 0 || !valid_id(argv[1])) {
        errno = EINVAL;
        return fail("invalid invocation");
    }
    (void)setsid();
    uid_t caller_uid = getuid();
    if (!owned_regular(argv[2], caller_uid) || !owned_regular(argv[3], caller_uid))
        return fail("source is not a private regular file");
    struct passwd *exec_pw = getpwnam(EXEC_USER);
    struct group *exec_gr = getgrnam(EXEC_USER);
    if (!exec_pw || !exec_gr || exec_pw->pw_uid == 0) return fail("missing dedicated execution user");
    uid_t exec_uid = exec_pw->pw_uid;
    gid_t exec_gid = exec_gr->gr_gid;

    char session[PATH_MAX], session_root[PATH_MAX], staging[PATH_MAX], input_dir[PATH_MAX];
    char scratch[PATH_MAX], source[PATH_MAX], bridge[PATH_MAX], main_dst[PATH_MAX], bridge_dst[PATH_MAX];
    if (snprintf(session, sizeof session, "%s/%lu-%s", SESSIONS, (unsigned long)caller_uid, argv[1]) >= (int)sizeof session) {
        errno = ENAMETOOLONG; return fail("session path too long");
    }
    if (make_dir(SESSIONS, 0700) != 0) return fail("create sessions directory");
    struct stat sessions_st;
    if (lstat(SESSIONS, &sessions_st) != 0 || !S_ISDIR(sessions_st.st_mode) || sessions_st.st_uid != 0 ||
        (sessions_st.st_mode & 077)) return fail("sessions directory is not protected");
    if (mkdir(session, 0700) != 0) return fail("create session directory");
    if (chown(session, 0, 0) != 0 || chmod(session, 0700) != 0) { int e = errno; remove_tree(session); errno = e; return fail("protect session directory"); }

    int rc = 125;
    int jail_id = -1;
    char jail_name[96];
    snprintf(jail_name, sizeof jail_name, "pi-%lu-%s", (unsigned long)caller_uid, argv[1]);
    snprintf(session_root, sizeof session_root, "%s/root", session);
    snprintf(staging, sizeof staging, "%s/staging", session);
    snprintf(input_dir, sizeof input_dir, "%s/input", staging);
    snprintf(scratch, sizeof scratch, "%s/scratch", staging);
    snprintf(source, sizeof source, "%s/Main.hs", input_dir);
    snprintf(bridge, sizeof bridge, "%s/Pi/Codemode.hs", input_dir);
    snprintf(main_dst, sizeof main_dst, "%s/Main.hs", input_dir);
    snprintf(bridge_dst, sizeof bridge_dst, "%s/Pi/Codemode.hs", input_dir);
    (void)source; (void)bridge;

    struct { const char *rel; const char *host; } host_mounts[] = {
        { "bin", "/bin" }, { "lib", "/lib" }, { "libexec", "/libexec" }, { "sbin", "/sbin" },
        { "usr/bin", "/usr/bin" }, { "usr/lib", "/usr/lib" }, { "usr/libexec", "/usr/libexec" },
        { "usr/share", "/usr/share" }, { "usr/local", "/usr/local" },
        { "etc", TEMPLATE_ETC }, { "opt/pi-codemode/store", STORE_HOST },
    };
    const char *dirs[] = {
        "bin", "lib", "libexec", "sbin", "usr", "usr/bin", "usr/lib", "usr/libexec", "usr/share",
        "usr/local", "etc", "dev", "work", "tmp", "opt", "opt/pi-codemode", "opt/pi-codemode/store",
    };

    if (make_dir(session_root, 0755) != 0) FAIL_GOTO("create jail root");
    if (make_dir(staging, 0700) != 0) FAIL_GOTO("create staging");
    if (make_dir(input_dir, 0755) != 0) FAIL_GOTO("create input");
    if (make_dir(scratch, 0700) != 0) FAIL_GOTO("create scratch");
    char pi_dir[PATH_MAX], runner_dst[PATH_MAX];
    snprintf(pi_dir, sizeof pi_dir, "%s/Pi", input_dir);
    if (make_dir(pi_dir, 0755) != 0) FAIL_GOTO("create Pi module directory");
    if (copy_file(argv[2], main_dst, 0444, 0, 0) != 0) FAIL_GOTO("copy Main.hs");
    if (copy_file(argv[3], bridge_dst, 0444, 0, 0) != 0) FAIL_GOTO("copy Codemode.hs");
    if (chown(scratch, exec_uid, exec_gid) != 0 || chmod(scratch, 0700) != 0) FAIL_GOTO("prepare scratch");
    for (size_t i = 0; i < sizeof(dirs) / sizeof(dirs[0]); ++i) {
        char path[PATH_MAX];
        if (snprintf(path, sizeof path, "%s/%s", session_root, dirs[i]) >= (int)sizeof path) { errno = ENAMETOOLONG; goto cleanup; }
        if (make_dir(path, 0755) != 0) FAIL_GOTO("create jail directory");
    }
    snprintf(runner_dst, sizeof runner_dst, "%s/runner", session_root);
    if (copy_file(RUNNER, runner_dst, 0555, 0, 0) != 0) FAIL_GOTO("install runner");
    for (size_t i = 0; i < sizeof(host_mounts) / sizeof(host_mounts[0]); ++i) {
        char target[PATH_MAX];
        if (snprintf(target, sizeof target, "%s/%s", session_root, host_mounts[i].rel) >= (int)sizeof target) { errno = ENAMETOOLONG; goto cleanup; }
        if (mount_nullfs(host_mounts[i].host, target, 1) != 0) FAIL_GOTO("mount host directory");
    }
    char mount_target[PATH_MAX];
    snprintf(mount_target, sizeof mount_target, "%s/work", session_root);
    if (mount_nullfs(input_dir, mount_target, 1) != 0) FAIL_GOTO("mount work");
    snprintf(mount_target, sizeof mount_target, "%s/tmp", session_root);
    if (mount_nullfs(scratch, mount_target, 0) != 0) FAIL_GOTO("mount tmp");
    snprintf(mount_target, sizeof mount_target, "%s/dev", session_root);
    if (mount_devfs(mount_target) != 0) FAIL_GOTO("mount devfs");

    jail_id = create_jail(jail_name, session_root);
    if (jail_id < 0) FAIL_GOTO("create jail");

    signal(SIGTERM, on_signal); signal(SIGINT, on_signal); signal(SIGHUP, on_signal);
    pid_t fork_child = fork();
    if (fork_child < 0) goto cleanup;
    child_pid = fork_child;
    if (fork_child == 0) {
        (void)setsid();
        if (jail_attach(jail_id) != 0) { fprintf(stderr, "sandbox: child jail_attach: %s\n", strerror(errno)); _exit(125); }
        if (setgroups(0, NULL) != 0) { fprintf(stderr, "sandbox: child setgroups: %s\n", strerror(errno)); _exit(125); }
        if (setgid(exec_gid) != 0) { fprintf(stderr, "sandbox: child setgid: %s\n", strerror(errno)); _exit(125); }
        if (setuid(exec_uid) != 0) { fprintf(stderr, "sandbox: child setuid: %s\n", strerror(errno)); _exit(125); }
        struct rlimit rl;
        rl.rlim_cur = rl.rlim_max = 30; (void)setrlimit(RLIMIT_CPU, &rl);
        rl.rlim_cur = rl.rlim_max = 64UL * 1024 * 1024; (void)setrlimit(RLIMIT_FSIZE, &rl);
        rl.rlim_cur = rl.rlim_max = 32; (void)setrlimit(RLIMIT_NPROC, &rl);
        rl.rlim_cur = rl.rlim_max = 64; (void)setrlimit(RLIMIT_NOFILE, &rl);
        if (chdir("/work") != 0) { fprintf(stderr, "sandbox: child chdir: %s\n", strerror(errno)); _exit(125); }
        char *const args[] = { "/runner", "/work/Main.hs", NULL };
        char *const envp[] = {
            "HOME=/tmp", "TMPDIR=/tmp", "PATH=/usr/local/bin:/usr/bin:/bin",
            "LD_LIBRARY_PATH=/usr/local/lib", "LANG=C.UTF-8", NULL
        };
        execve("/runner", args, envp);
        fprintf(stderr, "sandbox: child exec runner: %s\n", strerror(errno));
        _exit(127);
    }
    int status = 0;
    for (;;) {
        pid_t got = waitpid(child_pid, &status, WNOHANG);
        if (got == child_pid) { child_pid = -1; break; }
        if (got < 0 && errno != EINTR) { child_pid = -1; break; }
        if (stop_signal) {
            if (child_pid > 0) kill(-child_pid, SIGKILL);
            waitpid(child_pid, &status, 0);
            child_pid = -1;
            errno = EINTR;
            goto cleanup;
        }
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 10000000 };
        nanosleep(&ts, NULL);
    }
    rc = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);

cleanup:
    if (child_pid > 0) {
        kill(-child_pid, SIGKILL);
        waitpid(child_pid, NULL, 0);
    }
    if (jail_id > 0) {
        (void)jail_remove(jail_id);
    }
    signal(SIGTERM, SIG_IGN); signal(SIGINT, SIG_IGN); signal(SIGHUP, SIG_IGN);
    cleanup_mounts();
    if (remove_tree(session) != 0 && rc == 0) {
        rc = fail("remove session directory");
    }
    return rc;
}
