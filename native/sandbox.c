// Linux namespace launcher. Invoked only in a fresh, private staging directory.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <linux/securebits.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(op) do { if ((op) < 0) { perror("sandbox: " #op); _exit(125); } } while (0)

static void put(const char *file, const char *value) {
    int fd = open(file, O_WRONLY);
    CHECK(fd);
    CHECK(dprintf(fd, "%s", value));
    CHECK(close(fd));
}

static void hide_tree(const char *path) {
    if (access(path, F_OK) != 0) return;
    if (mount("tmpfs", path, "tmpfs", MS_RDONLY | MS_NOSUID | MS_NODEV, "size=1m") < 0) {
        fprintf(stderr, "sandbox: hide %s: %s\n", path, strerror(errno));
        _exit(125);
    }
}

static void bind_ro(const char *src, const char *dest, int dir) {
    if (dir) CHECK(mkdir(dest, 0755));
    else CHECK(close(creat(dest, 0600)));
    int recursive = 0;
    if (mount(src, dest, NULL, MS_BIND, NULL) < 0) {
        // WSL2 rejects some non-recursive binds; retry recursively and hide host-only submounts.
        if (errno != EINVAL || mount(src, dest, NULL, MS_BIND | MS_REC, NULL) < 0) {
            fprintf(stderr, "sandbox: bind mount %s -> %s: %s\n", src, dest, strerror(errno));
            _exit(125);
        }
        recursive = 1;
    }
    if (recursive && dir && strcmp(dest, "usr/lib") == 0) {
        hide_tree("usr/lib/wsl");
        hide_tree("usr/lib/modules");
    }
    if (mount(NULL, dest, NULL, MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NODEV | MS_NOSUID, NULL) < 0) {
        fprintf(stderr, "sandbox: remount %s read-only: %s\n", dest, strerror(errno));
        _exit(125);
    }
}

static void limit(int resource, rlim_t value) {
    struct rlimit r = {value, value};
    CHECK(setrlimit(resource, &r));
}

// Block nested namespaces, including clone3's indirect argument structure.
static void restrict_process(void) {
    struct sock_filter rules[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
#if defined(__x86_64__)
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
#elif defined(__aarch64__)
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_AARCH64, 1, 0),
#else
#error Unsupported architecture
#endif
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0x3fffffff),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_unshare, 4, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_setns, 3, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_NEWUSER, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog filter = {sizeof rules / sizeof *rules, rules};
    CHECK(prctl(PR_SET_SECUREBITS, SECBIT_NOROOT | SECBIT_NOROOT_LOCKED, 0, 0, 0));
    CHECK(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
    CHECK(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter));
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--probe-interactive") == 0) return 0;
    if (argc != 4 && argc != 5) return 125;
    int interactive = argc == 5 && strcmp(argv[4], "--interactive") == 0;
    if (argc == 5 && !interactive) return 125;
    char uid[48], gid[48];
    snprintf(uid, sizeof uid, "0 %u 1\n", getuid());
    snprintf(gid, sizeof gid, "0 %u 1\n", getgid());
    CHECK(setsid());
    CHECK(unshare(CLONE_NEWUSER));
    put("/proc/self/setgroups", "deny");
    put("/proc/self/uid_map", uid);
    put("/proc/self/gid_map", gid);
    CHECK(unshare(CLONE_NEWNS | CLONE_NEWNET | CLONE_NEWIPC | CLONE_NEWUTS | CLONE_NEWPID));
    CHECK(mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL));
    int alive[2];
    CHECK(pipe2(alive, O_CLOEXEC | O_NONBLOCK));
    pid_t pid = fork();
    CHECK(pid);
    if (pid) {
        int status;
        CHECK(waitpid(pid, &status, 0));
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
    // PID 1's death tears down every descendant, including compiler subprocesses.
    close(alive[1]);
    CHECK(prctl(PR_SET_PDEATHSIG, SIGKILL));
    char byte;
    if (read(alive[0], &byte, 1) != -1 || errno != EAGAIN) return 125;
    CHECK(syscall(SYS_close_range, 3, ~0U, 0));
    CHECK(mkdir("root", 0700));
    CHECK(mount("tmpfs", "root", "tmpfs", MS_NOSUID | MS_NODEV, "size=1m"));
    CHECK(chdir("root"));
    int bundled = *argv[3] != 0;
    if (bundled) {
        bind_ro(argv[3], "usr", 1);
    } else {
        CHECK(mkdir("usr", 0755));
        bind_ro("/usr/bin", "usr/bin", 1);
        bind_ro("/usr/lib", "usr/lib", 1);
        if (!access("/var/lib/ghc", F_OK)) {
            CHECK(mkdir("var", 0755)); CHECK(mkdir("var/lib", 0755));
            bind_ro("/var/lib/ghc", "var/lib/ghc", 1);
        }
    }
    // Debian and Ubuntu use $ORIGIN for GHC's shared libraries. Give the
    // loader a synthetic executable path without mounting host procfs.
    if (bundled || access("usr/lib/ghc/bin", F_OK) == 0) {
        // glibc resolves $ORIGIN via readlink. Do not expose procfs.
        CHECK(mkdir("proc", 0755));
        CHECK(mkdir("proc/self", 0755));
        CHECK(symlink("/usr/lib/ghc/bin/ghc", "proc/self/exe"));
    }
    CHECK(symlink("usr/bin", "bin"));
    CHECK(symlink("usr/lib", "lib"));
#if defined(__x86_64__)
    if (!bundled && access("/lib64/ld-linux-x86-64.so.2", F_OK) == 0) {
        CHECK(mkdir("lib64", 0755));
        bind_ro("/lib64/ld-linux-x86-64.so.2", "lib64/ld-linux-x86-64.so.2", 0);
    } else {
        CHECK(symlink("usr/lib", "lib64"));
    }
#else
    CHECK(symlink("usr/lib", "lib64"));
#endif

    CHECK(mkdir("work", 0755));
    bind_ro(argv[1], "work/Main.hs", 0);
    if (*argv[2]) {
        CHECK(mkdir("work/Pi", 0755));
        bind_ro(argv[2], "work/Pi/Codemode.hs", 0);
    }
    CHECK(mkdir("tmp", 0700));
    CHECK(mount("tmpfs", "tmp", "tmpfs", MS_NOSUID | MS_NODEV, "size=64m"));
    CHECK(mkdir("dev", 0755));
    CHECK(close(creat("dev/null", 0600)));
    CHECK(mount("/dev/null", "dev/null", NULL, MS_BIND, NULL));
    CHECK(mount(NULL, ".", NULL, MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV, NULL));
    CHECK(chroot(".")); CHECK(chdir("/work"));
    limit(RLIMIT_AS, 2147483648UL); limit(RLIMIT_CPU, 30); limit(RLIMIT_CORE, 0);
    restrict_process();
    char *env[] = {"HOME=/tmp", "TMPDIR=/tmp", "LANG=C.UTF-8", "PATH=/usr/bin:/bin", NULL};
    if (interactive) {
        char *iargs[16]; int n = 0;
        if (bundled) {
            iargs[n++] = "/usr/lib/ghc/bin/ghc";
            iargs[n++] = "-B/usr/lib/ghc";
        } else {
            iargs[n++] = "/usr/bin/ghc";
        }
        iargs[n++] = "-ignore-dot-ghci"; iargs[n++] = "-package-env"; iargs[n++] = "-";
        if (bundled && access("/usr/lib/ghc/pi-codemode/db/package.cache", R_OK) == 0) {
            iargs[n++] = "-package-db"; iargs[n++] = "/usr/lib/ghc/pi-codemode/db";
        }
        iargs[n++] = "-package=aeson"; iargs[n++] = "-i."; iargs[n++] = "--interactive"; iargs[n++] = NULL;
        execve(iargs[0], iargs, env);
    } else {
        char *args[] = {"/usr/lib/ghc/bin/ghc", "-B/usr/lib/ghc", "-ignore-dot-ghci", "-package-env", "-", "-package=aeson", "Main.hs", "-e", "main", NULL};
        if (!bundled) args[1] = "/usr/bin/ghc";
        char **cmd = args + !bundled;
        execve(*cmd, cmd, env);
    }
    perror("GHC"); return 127;
}
