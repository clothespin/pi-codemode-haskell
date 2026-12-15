// macOS Seatbelt launcher: copy the script into a private working
// directory, restrict the child with sandbox_init, apply limits, and exec GHC.
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

typedef int (*sandbox_init_fn)(const char *, uint64_t, char **);
typedef void (*sandbox_free_error_fn)(char *);

#define CHECK(op) do { if ((op) < 0) { perror("sandbox: " #op); _exit(125); } } while (0)

static void copy_file(const char *src, const char *dst) {
    int in = open(src, O_RDONLY);
    CHECK(in);
    int out = open(dst, O_WRONLY | O_CREAT | O_TRUNC, 0444);
    CHECK(out);
    char buf[65536];
    ssize_t n;
    while ((n = read(in, buf, sizeof buf)) > 0) {
        char *p = buf;
        while (n > 0) { ssize_t w = write(out, p, (size_t)n); CHECK(w); p += w; n -= w; }
    }
    if (n < 0) CHECK(-1);
    CHECK(close(in)); CHECK(close(out));
}

static void append(char *buf, size_t cap, size_t *len, const char *s) {
    size_t n = strlen(s);
    if (*len + n + 1 >= cap) { fprintf(stderr, "sandbox: profile too large\n"); _exit(125); }
    memcpy(buf + *len, s, n + 1); *len += n;
}

static void quoted_append(char *buf, size_t cap, size_t *len, const char *prefix, const char *path, const char *suffix) {
    append(buf, cap, len, prefix);
    append(buf, cap, len, "\"");
    for (const char *p = path; *p; p++) {
        if (*p == '\\' || *p == '\"') append(buf, cap, len, "\\");
        char ch[2] = {*p, 0}; append(buf, cap, len, ch);
    }
    append(buf, cap, len, suffix);
}

static void allow_read(char *buf, size_t cap, size_t *len, const char *path, int subpath) {
    if (!path || !*path) return;
    char rule[PATH_MAX + 128];
    snprintf(rule, sizeof rule, "(allow file-read* (%s \"%s\"))\n", subpath ? "subpath" : "literal", path);
    // Escape quotes in a separate quoted append for paths with unusual characters.
    quoted_append(buf, cap, len, "(allow file-read* (", path, subpath ? "\")\n" : "\")\n");
    (void)rule;
}

static void allow_ancestors(char *buf, size_t cap, size_t *len, const char *path) {
    if (!path || !*path) return;
    char tmp[PATH_MAX];
    strncpy(tmp, path, sizeof tmp - 1); tmp[sizeof tmp - 1] = 0;
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = 0;
            quoted_append(buf, cap, len, "(allow file-read-metadata (literal ", tmp, "\"))\n");
            *p = '/';
        }
    }
    quoted_append(buf, cap, len, "(allow file-read-metadata (literal ", tmp, "\"))\n");
}

static void limit(int resource, rlim_t value) {
    struct rlimit r = {value, value};
    if (setrlimit(resource, &r) < 0) {
        fprintf(stderr, "sandbox: setrlimit(%d): %s\n", resource, strerror(errno));
        _exit(125);
    }
}

int main(int argc, char **argv) {
    if (argc < 3) return 125;
    const char *source = argv[1];
    const char *bridge = argv[2];
    const char *ghc = argc > 3 && *argv[3] ? argv[3] : NULL;
    const char *pkgdb = argc > 4 && *argv[4] ? argv[4] : NULL;
    const char *libdir = argc > 5 && *argv[5] ? argv[5] : NULL;
    char base[PATH_MAX], work[PATH_MAX], tmp[PATH_MAX];
    CHECK(realpath(".", base));
    snprintf(work, sizeof work, "%s/work", base);
    snprintf(tmp, sizeof tmp, "%s/work/tmp", base);
    CHECK(mkdir(work, 0700)); CHECK(mkdir(tmp, 0700));
    snprintf(work + strlen(work), sizeof work - strlen(work), "/Pi");
    CHECK(mkdir(work, 0700));
    // work variable now ends in /Pi; restore the work root.
    snprintf(work, sizeof work, "%s/work", base);
    char mainpath[PATH_MAX], bridgepath[PATH_MAX];
    snprintf(mainpath, sizeof mainpath, "%s/Main.hs", work);
    snprintf(bridgepath, sizeof bridgepath, "%s/Pi/Codemode.hs", work);
    copy_file(source, mainpath);
    copy_file(bridge, bridgepath);
    CHECK(chmod(mainpath, 0444)); CHECK(chmod(bridgepath, 0444));
    const char *ghc_candidates[] = {ghc, "/opt/homebrew/bin/ghc", "/usr/local/bin/ghc", "/usr/bin/ghc", NULL};
    for (int i = 0; ghc_candidates[i]; i++) if (ghc_candidates[i] && access(ghc_candidates[i], X_OK) == 0) { ghc = ghc_candidates[i]; break; }
    if (!ghc || access(ghc, X_OK) != 0) { fprintf(stderr, "sandbox: GHC not found\n"); return 127; }
    char realghc[PATH_MAX];
    if (realpath(ghc, realghc)) ghc = realghc;
    char ghcprefix[PATH_MAX];
    strncpy(ghcprefix, ghc, sizeof ghcprefix - 1); ghcprefix[sizeof ghcprefix - 1] = 0;
    for (int i = 0; i < 2; i++) { char *s = strrchr(ghcprefix, '/'); if (s) *s = 0; }
    char store[PATH_MAX] = "";
    if (pkgdb) {
        strncpy(store, pkgdb, sizeof store - 1);
        char *s = strrchr(store, '/'); if (s) *s = 0;
    }
    char profile[16384]; size_t plen = 0; profile[0] = 0;
    append(profile, sizeof profile, &plen, "(version 1)\n(deny default)\n");
    append(profile, sizeof profile, &plen, "(allow process*)\n(allow sysctl-read)\n");
    append(profile, sizeof profile, &plen, "(allow file-read* (subpath \"/System\") (subpath \"/usr\") (subpath \"/bin\") (subpath \"/sbin\") (subpath \"/Library\") (subpath \"/Applications\") (subpath \"/opt/homebrew\") (subpath \"/usr/local\"))\n");
    append(profile, sizeof profile, &plen, "(allow file-read* (literal \"/dev/null\") (literal \"/dev/urandom\") (literal \"/dev/random\"))\n");
    quoted_append(profile, sizeof profile, &plen, "(allow file-read* (subpath ", work, "\"))\n");
    quoted_append(profile, sizeof profile, &plen, "(allow file-write* (subpath ", tmp, "\"))\n");
    append(profile, sizeof profile, &plen, "(allow file-write* (literal \"/dev/null\"))\n");
    allow_ancestors(profile, sizeof profile, &plen, base);
    allow_ancestors(profile, sizeof profile, &plen, ghc);
    allow_ancestors(profile, sizeof profile, &plen, libdir);
    allow_ancestors(profile, sizeof profile, &plen, store);
    allow_read(profile, sizeof profile, &plen, ghc, 0);
    allow_read(profile, sizeof profile, &plen, ghcprefix, 1);
    allow_read(profile, sizeof profile, &plen, libdir, 1);
    allow_read(profile, sizeof profile, &plen, store, 1);
    append(profile, sizeof profile, &plen, "(allow file-read-metadata (literal \"/\"))\n");
    CHECK(setsid());
    pid_t pid = fork();
    CHECK(pid);
    if (pid) {
        int status;
        while (waitpid(pid, &status, 0) < 0) if (errno != EINTR) return 125;
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
    limit(RLIMIT_CPU, 30); limit(RLIMIT_CORE, 0); limit(RLIMIT_FSIZE, 64UL * 1024 * 1024);
    void *lib = dlopen("/usr/lib/libsandbox.1.dylib", RTLD_LAZY);
    if (!lib) { fprintf(stderr, "sandbox: libsandbox unavailable\n"); _exit(125); }
    sandbox_init_fn sandbox_init = (sandbox_init_fn)dlsym(lib, "sandbox_init");
    sandbox_free_error_fn sandbox_free_error = (sandbox_free_error_fn)dlsym(lib, "sandbox_free_error");
    if (!sandbox_init) { fprintf(stderr, "sandbox: sandbox_init unavailable\n"); _exit(125); }
    char *err = NULL;
    if (sandbox_init(profile, 0, &err) != 0) {
        fprintf(stderr, "sandbox: sandbox_init failed: %s\n", err ? err : "unknown error");
        if (err && sandbox_free_error) sandbox_free_error(err);
        _exit(125);
    }
    CHECK(chdir(tmp));
    char *env[] = {"HOME=/tmp", "TMPDIR=/tmp", "LANG=en_US.UTF-8", "PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin", NULL};
    // HOME/TMPDIR must point at the writable scratch; use absolute paths below.
    char homevar[PATH_MAX + 8], tmpvar[PATH_MAX + 8];
    snprintf(homevar, sizeof homevar, "HOME=%s", tmp);
    snprintf(tmpvar, sizeof tmpvar, "TMPDIR=%s", tmp);
    env[0] = homevar; env[1] = tmpvar;
    char *args[16]; int n = 0;
    args[n++] = (char *)ghc;
    args[n++] = "-ignore-dot-ghci"; args[n++] = "-package-env"; args[n++] = "-";
    if (pkgdb && *pkgdb) { args[n++] = "-package-db"; args[n++] = (char *)pkgdb; }
    args[n++] = "-package=aeson"; args[n++] = "-i../"; args[n++] = "../Main.hs"; args[n++] = "-e"; args[n++] = "main"; args[n++] = NULL;
    execve(ghc, args, env);
    perror("GHC"); return 127;
}
