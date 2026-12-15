/*
 * FreeBSD jail broker for pi-codemode-haskell.
 *
 * Install root-owned, mode 4755 only after audit. The binary intentionally
 * accepts no jail parameters or arbitrary executable: the template and GHC
 * paths are compile-time constants. Pi passes a random hex session ID and
 * two user-owned source files. The broker copies them into a private session
 * directory, starts the fixed Haskell runner in a no-network jail, and removes
 * the session after the runner exits.
 *
 * This is a broker prototype. Do not install setuid until the target FreeBSD
 * host has reviewed this file and the accompanying setup documentation.
 */
#define _WITH_GETLINE
#include <sys/param.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <sys/jail.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define TEMPLATE "/usr/local/libexec/pi-codemode/jail"
#define SESSIONS TEMPLATE "/sessions"
#define MAX_ID 64
#define COPY_MODE 0600

static volatile sig_atomic_t child_pid = -1;
static volatile sig_atomic_t jail_id = -1;
static char session_path[PATH_MAX];

static int fail(const char *what) {
    fprintf(stderr, "sandbox: %s: %s\n", what, strerror(errno));
    return 125;
}

static void cleanup(int code) {
    if (jail_id > 0) jail_remove(jail_id);
    if (session_path[0]) {
        char command[PATH_MAX + 32];
        /* session_path is constructed from numeric uid and validated hex id. */
        snprintf(command, sizeof command, "/bin/rm -rf -- %s", session_path);
        system(command);
    }
    _exit(code);
}

static void on_signal(int signal_number) {
    if (child_pid > 0) kill(child_pid, SIGKILL);
    if (jail_id > 0) jail_remove(jail_id);
    _exit(128 + signal_number);
}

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
    if (lstat(path, &st) != 0 || !S_ISREG(st.st_mode) || st.st_uid != uid ||
        (st.st_mode & (S_IWGRP | S_IWOTH))) {
        errno = EPERM;
        return 0;
    }
    return 1;
}

static int copy_file(const char *source, const char *destination, uid_t uid) {
    int input = -1, output = -1;
    char buffer[65536];
    ssize_t count;
    if (!owned_regular(source, uid)) return -1;
    input = open(source, O_RDONLY | O_NOFOLLOW);
    if (input < 0) return -1;
    output = open(destination, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, COPY_MODE);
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
    if (fchown(output, uid, getgid()) != 0) goto error;
    close(input); close(output); return 0;
error:
    { int saved = errno; if (input >= 0) close(input); if (output >= 0) close(output); unlink(destination); errno = saved; }
    return -1;
}

static int jail_create(const char *name, const char *root, uid_t uid) {
    struct iovec values[12];
    int i = 0;
    char hostname[96];
    snprintf(hostname, sizeof hostname, "pi-%s", name);
    values[i++] = (struct iovec){.iov_base = "name", .iov_len = 5};
    values[i++] = (struct iovec){.iov_base = (void *)name, .iov_len = strlen(name) + 1};
    values[i++] = (struct iovec){.iov_base = "path", .iov_len = 5};
    values[i++] = (struct iovec){.iov_base = (void *)root, .iov_len = strlen(root) + 1};
    values[i++] = (struct iovec){.iov_base = "host.hostname", .iov_len = 14};
    values[i++] = (struct iovec){.iov_base = hostname, .iov_len = strlen(hostname) + 1};
    values[i++] = (struct iovec){.iov_base = "persist", .iov_len = 8};
    values[i++] = (struct iovec){.iov_base = NULL, .iov_len = 0};
    values[i++] = (struct iovec){.iov_base = "ip4", .iov_len = 4};
    values[i++] = (struct iovec){.iov_base = "disable", .iov_len = 8};
    values[i++] = (struct iovec){.iov_base = "ip6", .iov_len = 4};
    values[i++] = (struct iovec){.iov_base = "disable", .iov_len = 8};
    jail_id = jail_set(values, i, JAIL_CREATE | JAIL_DYING);
    if (jail_id < 0) return -1;
    (void)uid;
    return 0;
}

int main(int argc, char **argv) {
    /* id, Main.hs, Pi/Codemode.hs; stdin/stdout/stderr remain Pi's pipes. */
    if (argc != 4 || geteuid() != 0 || getuid() == 0 || !valid_id(argv[1])) {
        errno = EINVAL;
        return fail("invalid invocation");
    }
    uid_t uid = getuid();
    gid_t gid = getgid();
    if (!owned_regular(argv[2], uid) || !owned_regular(argv[3], uid)) return fail("source is not a private regular file");
    if (snprintf(session_path, sizeof session_path, "%s/%lu-%s", SESSIONS, (unsigned long)uid, argv[1]) >= (int)sizeof session_path)
        return fail("session path too long");
    if (mkdir(session_path, 0700) != 0) return fail("create session directory");
    char source[PATH_MAX], bridge[PATH_MAX], scratch[PATH_MAX], jail_name[96];
    snprintf(source, sizeof source, "%s/Main.hs", session_path);
    snprintf(bridge, sizeof bridge, "%s/Pi.Codemode.hs", session_path);
    snprintf(scratch, sizeof scratch, "%s/tmp", session_path);
    snprintf(jail_name, sizeof jail_name, "pi-%lu-%s", (unsigned long)uid, argv[1]);
    if (mkdir(scratch, 0700) != 0 || copy_file(argv[2], source, uid) != 0 || copy_file(argv[3], bridge, uid) != 0)
        cleanup(125);
    if (chown(session_path, uid, gid) != 0 || chmod(session_path, 0700) != 0) cleanup(125);
    if (jail_create(jail_name, TEMPLATE, uid) != 0) cleanup(125);

    signal(SIGTERM, on_signal); signal(SIGINT, on_signal); signal(SIGHUP, on_signal); signal(SIGCHLD, SIG_DFL);
    child_pid = fork();
    if (child_pid < 0) cleanup(125);
    if (child_pid == 0) {
        char *const args[] = {"/usr/local/bin/pi-codemode-runner", source, bridge, session_path, NULL};
        if (setgid(gid) != 0 || setuid(uid) != 0) _exit(125);
        setenv("HOME", "/tmp", 1); setenv("TMPDIR", "/tmp", 1);
        execv(args[0], args);
        _exit(127);
    }
    int status;
    if (waitpid(child_pid, &status, 0) < 0) cleanup(125);
    child_pid = -1;
    if (jail_id > 0 && jail_remove(jail_id) != 0 && errno != ENOENT) cleanup(125);
    jail_id = -1;
    if (unlink(source) != 0 || unlink(bridge) != 0 || rmdir(scratch) != 0 || rmdir(session_path) != 0) cleanup(125);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
