/* Standalone AppContainer feasibility test, not a launcher for untrusted code. */
#define _WIN32_WINNT 0x0a00
#include <winsock2.h>
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <ntsecapi.h>
#include <userenv.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#define DEADLINE_MS 10000
#define GHC_DEADLINE_MS 60000
#define TOOLCHAIN_DRIVE L"X:"

static const char th_source[] =
    "{-# LANGUAGE TemplateHaskell #-}\n"
    "import Language.Haskell.TH.Syntax (runIO)\n"
    "import System.IO (IOMode(ReadMode), hGetChar, withFile)\n"
    "import System.IO.Error (isPermissionError, tryIOError)\n"
    "compileDenied :: Bool\n"
    "compileDenied = $(do\n"
    "  result <- runIO (tryIOError (withFile \"../../private.txt\" ReadMode hGetChar))\n"
    "  case result of\n"
    "    Left e | isPermissionError e -> [| True |]\n"
    "    _ -> fail \"Template Haskell was not denied access to the private file\")\n"
    "main :: IO ()\n"
    "main = do\n"
    "  result <- tryIOError (withFile \"../../private.txt\" ReadMode hGetChar)\n"
    "  case result of\n"
    "    Left e | compileDenied && isPermissionError e -> putStrLn \"th-and-runtime-ok\"\n"
    "    _ -> fail \"Execution was not denied access to the private file\"\n";

static int fail(const char *what, unsigned long code) {
    fprintf(stderr, "%s (0x%08lx)\n", what, code);
    return 1;
}

static BOOL path(WCHAR *out, const WCHAR *dir, const WCHAR *name) {
    return swprintf(out, MAX_PATH, L"%ls\\%ls", dir, name) >= 0;
}

static BOOL write_file(const WCHAR *name, const char *text) {
    HANDLE file = CreateFileW(name, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return FALSE;
    DWORD size = (DWORD)strlen(text), written;
    BOOL ok = WriteFile(file, text, size, &written, NULL) && written == size;
    DWORD error = GetLastError();
    CloseHandle(file);
    SetLastError(error);
    return ok;
}

static DWORD update_access(WCHAR *file, PSID sid, ACCESS_MODE mode, DWORD rights, DWORD inheritance) {
    PSECURITY_DESCRIPTOR sd = NULL;
    PACL original = NULL, updated = NULL;
    DWORD error = GetNamedSecurityInfoW(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
        NULL, NULL, &original, NULL, &sd);
    if (error == ERROR_SUCCESS) {
        EXPLICIT_ACCESSW entry = {0};
        entry.grfAccessPermissions = rights;
        entry.grfAccessMode = mode;
        entry.grfInheritance = inheritance;
        BuildTrusteeWithSidW(&entry.Trustee, sid);
        error = SetEntriesInAclW(1, &entry, original, &updated);
        if (error == ERROR_SUCCESS)
            error = SetNamedSecurityInfoW(file, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                NULL, NULL, updated, NULL);
    }
    LocalFree(updated);
    LocalFree(sd);
    return error;
}

static DWORD allow_low_writes(WCHAR *dir) {
    PSECURITY_DESCRIPTOR sd = NULL;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(L"S:(ML;OICI;NW;;;LW)",
            SDDL_REVISION_1, &sd, NULL)) return GetLastError();
    PACL label = NULL;
    BOOL present, defaulted;
    DWORD error = ERROR_INVALID_SECURITY_DESCR;
    if (GetSecurityDescriptorSacl(sd, &present, &label, &defaulted) && present)
        error = SetNamedSecurityInfoW(dir, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
            NULL, NULL, NULL, label);
    LocalFree(sd);
    return error;
}

static BOOL query_token_flag(TOKEN_INFORMATION_CLASS info_class, BOOL *value) {
    HANDLE token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return FALSE;
    DWORD size;
    BOOL ok = GetTokenInformation(token, info_class, value, sizeof(*value), &size);
    DWORD error = GetLastError();
    CloseHandle(token);
    SetLastError(error);
    return ok;
}

static int connect_loopback(u_short port) {
    SOCKET conn = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (conn == INVALID_SOCKET) return WSAGetLastError();
    struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = port };
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    u_long nonblocking = 1;
    int result;
    if (ioctlsocket(conn, FIONBIO, &nonblocking) == SOCKET_ERROR) {
        result = WSAGetLastError();
    } else if (connect(conn, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
        result = 0;
    } else if ((result = WSAGetLastError()) == WSAEWOULDBLOCK) {
        fd_set write_set, error_set;
        FD_ZERO(&write_set); FD_SET(conn, &write_set);
        FD_ZERO(&error_set); FD_SET(conn, &error_set);
        struct timeval timeout = { 2, 0 };
        int selected = select(0, NULL, &write_set, &error_set, &timeout);
        int size = sizeof(result);
        if (selected == 0) result = WSAETIMEDOUT;
        else if (selected == SOCKET_ERROR ||
                getsockopt(conn, SOL_SOCKET, SO_ERROR, (char *)&result, &size) == SOCKET_ERROR)
            result = WSAGetLastError();
    }
    closesocket(conn);
    return result;
}

static int expect_denied(const WCHAR *file, DWORD access, const char *what) {
    HANDLE handle = CreateFileW(file, access, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (handle != INVALID_HANDLE_VALUE) {
        CloseHandle(handle);
        return fail(what, ERROR_SUCCESS);
    }
    DWORD error = GetLastError();
    return error == ERROR_ACCESS_DENIED ? 0 : fail(what, error);
}

static int check_token(void) {
    BOOL container;
    if (!query_token_flag(TokenIsAppContainer, &container)) return fail("Query AppContainer token", GetLastError());
    return container ? 0 : fail("Expected an AppContainer token", 0);
}

static int worker(const WCHAR *scratch) {
    if (check_token()) return 1;
    WCHAR ready[MAX_PATH];
    if (!path(ready, scratch, L"worker-ready") || !write_file(ready, "ok"))
        return fail("Worker write to scratch", GetLastError());
    Sleep(INFINITE);
    return 1;
}

static int run_ghc(const WCHAR *ghc, const WCHAR *scratch, const WCHAR *source, const WCHAR *package_db) {
    WCHAR command[4 * MAX_PATH + 192], executable[MAX_PATH], packages[MAX_PATH + 48] = L"";
    if (!path(executable, scratch, L"smoke.exe")) return fail("Resolve smoke executable", 0);
    if (*package_db && swprintf(packages, ARRAYSIZE(packages), L"-i.. -package-db \"%ls\" -package aeson", package_db) < 0)
        return fail("Package database path too long", 0);
    STARTUPINFOW startup = { .cb = sizeof(startup), .dwFlags = STARTF_USESTDHANDLES };
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    for (int compile = 1; compile >= 0; --compile) {
        /* The GHC library path must not rely on the sandboxed DOS volume lookup. */
        int len = compile ? swprintf(command, ARRAYSIZE(command),
            L"\"%ls\" -B" TOOLCHAIN_DRIVE L"\\lib -v0 -tmpdir . -odir . -hidir . -no-user-package-db -package-env - %ls -o smoke.exe \"%ls\"",
            ghc, packages, source) : swprintf(command, ARRAYSIZE(command), L"\"%ls\"", executable);
        if (len < 0) return fail("Smoke command line too long", 0);
        PROCESS_INFORMATION pi;
        if (!CreateProcessW(compile ? ghc : executable, command, NULL, NULL, TRUE,
                CREATE_NO_WINDOW, NULL, scratch, &startup, &pi)) return fail("Start smoke compiler or executable", GetLastError());
        CloseHandle(pi.hThread);
        if (!compile && *package_db) {
            printf("worker:%lu\n", pi.dwProcessId);
            fflush(stdout);
        }
        DWORD status = WaitForSingleObject(pi.hProcess, GHC_DEADLINE_MS), code = 0;
        if (status == WAIT_OBJECT_0 && !GetExitCodeProcess(pi.hProcess, &code)) code = GetLastError();
        CloseHandle(pi.hProcess);
        if (status != WAIT_OBJECT_0 || code != 0) return fail(compile ? "GHC compile failed" : "Smoke run failed",
            status == WAIT_OBJECT_0 ? code : status);
    }
    return 0;
}

static int child(WCHAR **argv) {
    const WCHAR *scratch = argv[2], *source = argv[3], *secret = argv[4], *ghc = argv[8], *package_db = argv[9];
    BOOL lpac = wcscmp(argv[6], L"1") == 0;
    if (check_token()) return 1;
    if (GetEnvironmentVariableW(L"PI_WINDOWS_PROBE_SECRET", NULL, 0) != 0)
        return fail("Child inherited the host environment", 0);
    char input[2];
    DWORD received;
    if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), input, sizeof(input), &received, NULL) ||
            received != sizeof(input) || memcmp(input, "ok", sizeof(input)) != 0)
        return fail("Read child stdin pipe", GetLastError());
    HANDLE file = CreateFileW(source, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return fail("Read staged source", GetLastError());
    char buf[6];
    BOOL read = ReadFile(file, buf, sizeof(buf), &received, NULL);
    CloseHandle(file);
    if (!read || received != sizeof(buf) || memcmp(buf, *ghc ? th_source : "source", sizeof(buf)) != 0)
        return fail("Wrong source contents", GetLastError());
    if (expect_denied(source, GENERIC_WRITE, "Expected staged source write denial") ||
            expect_denied(secret, GENERIC_READ, "Expected private file read denial") ||
            (*ghc && expect_denied(ghc, GENERIC_WRITE, "Expected compiler executable write denial"))) return 1;
    /* Prove the LPAC opt-out with a file granting access only to All Application Packages. */
    if (lpac) {
        if (expect_denied(argv[7], GENERIC_READ, "LPAC should opt out of All Application Packages access")) return 1;
    } else {
        HANDLE public_file = CreateFileW(argv[7], GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
        if (public_file == INVALID_HANDLE_VALUE) return fail("Regular AppContainer should have All Application Packages access", GetLastError());
        CloseHandle(public_file);
    }

    WSADATA wsa;
    int error = WSAStartup(MAKEWORD(2, 2), &wsa);
    if (error == 0) {
        error = connect_loopback(htons((u_short)wcstoul(argv[5], NULL, 10)));
        WSACleanup();
        if (error != WSAEACCES && error != WSAETIMEDOUT)
            return fail("Expected TCP loopback access to be blocked", error);
    } else if (!lpac || error != WSASYSCALLFAILURE) {
        return fail("Initialize Winsock in child", error);
    } else {
        /* Server 2022 Core with no LPAC capabilities fails at Winsock initialization. */
        puts("network: Winsock unavailable in LPAC");
    }

    if (*ghc && run_ghc(ghc, scratch, source, package_db)) return 1;
    if (*package_db) return fail("Expected the bridge job to be cancelled while the script awaited a reply", 0);
    WCHAR command[2 * MAX_PATH + 32];
    if (swprintf(command, ARRAYSIZE(command), L"\"%ls\" --worker \"%ls\"", argv[0], scratch) < 0)
        return fail("Worker command line too long", 0);
    STARTUPINFOW startup = { .cb = sizeof(startup) };
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(argv[0], command, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, scratch, &startup, &pi))
        return fail("Start AppContainer worker", GetLastError());
    CloseHandle(pi.hThread);
    printf("worker:%lu\n", pi.dwProcessId);
    fflush(stdout);
    WaitForSingleObject(pi.hProcess, INFINITE);
    CloseHandle(pi.hProcess);
    return 1; /* A passing run kills the worker and child while both are still running. */
}

static int parent(BOOL lpac, WCHAR *toolchain, const WCHAR *version, const WCHAR *store_entry, const WCHAR *checkout) {
    WCHAR ghc[MAX_PATH] = L"", package_db[MAX_PATH] = L"";
    static WCHAR fixture[MAX_PATH], bridge_in[MAX_PATH], bridge_dir[MAX_PATH], bridge_out[MAX_PATH];
    if (toolchain) {
        if ((toolchain[0] < L'A' || (toolchain[0] > L'Z' && toolchain[0] < L'a') || toolchain[0] > L'z') ||
                toolchain[1] != L':' || toolchain[2] != L'\\' || !toolchain[3] ||
                !*version || wcsspn(version, L"0123456789.") != wcslen(version))
            return fail("Expected an absolute toolchain directory and a numeric GHC version", 0);
        if (swprintf(ghc, ARRAYSIZE(ghc), TOOLCHAIN_DRIVE L"\\bin\\ghc-%ls.exe", version) < 0)
            return fail("GHC version string too long", 0);
    }
    if (checkout) {
        WCHAR absolute[MAX_PATH], prefix[MAX_PATH];
        int n = swprintf(prefix, ARRAYSIZE(prefix), L"ghc-%ls", version);
        if (n <= 0 || wcsncmp(store_entry, prefix, (size_t)n) != 0 ||
                (store_entry[n] && (store_entry[n] != L'-' || !store_entry[n + 1] ||
                    wcsspn(store_entry + n + 1, L"0123456789abcdef") != wcslen(store_entry + n + 1))))
            return fail("Expected a Cabal store entry named ghc-<version>[-<abi>]", 0);
        DWORD size = GetFullPathNameW(checkout, ARRAYSIZE(absolute), absolute, NULL);
        if (!size || size >= ARRAYSIZE(absolute) || !path(fixture, absolute, L"test\\windows-bridge-smoke.hs") ||
                !path(bridge_in, absolute, L"haskell\\Pi\\Codemode.hs") ||
                swprintf(package_db, ARRAYSIZE(package_db), TOOLCHAIN_DRIVE L"\\pi-deps\\%ls\\package.db", store_entry) < 0)
            return fail("Resolve checkout and Aeson package database", 0);
    }
    BYTE admin_sid[SECURITY_MAX_SID_SIZE];
    DWORD sid_bytes = sizeof(admin_sid);
    BOOL admin;
    if (!CreateWellKnownSid(WinBuiltinAdministratorsSid, NULL, admin_sid, &sid_bytes) ||
            !CheckTokenMembership(NULL, admin_sid, &admin)) return fail("Check caller account", GetLastError());
    if (admin) return fail("Run as a standard user", 0);
    GUID id;
    WCHAR temp[MAX_PATH], profile[72], self[MAX_PATH];
    if (!RtlGenRandom(&id, sizeof(id))) return fail("Get random profile ID", GetLastError());
    DWORD len = GetTempPathW(ARRAYSIZE(temp), temp);
    DWORD self_len = GetModuleFileNameW(NULL, self, ARRAYSIZE(self));
    if (len == 0 || len >= ARRAYSIZE(temp) || self_len == 0 || self_len >= ARRAYSIZE(self) ||
            swprintf(profile, ARRAYSIZE(profile), L"PiCodemodeProbe-%08lx-%04x-%04x-%02x%02x%02x%02x%02x%02x%02x%02x",
                id.Data1, id.Data2, id.Data3, id.Data4[0], id.Data4[1], id.Data4[2], id.Data4[3],
                id.Data4[4], id.Data4[5], id.Data4[6], id.Data4[7]) < 0) return fail("Resolve probe paths", 0);
    /* Heap/static buffers avoid a large Windows stack frame. No caller-controlled path is rewritten. */
    static WCHAR root[MAX_PATH], staged[MAX_PATH], scratch[MAX_PATH], source[MAX_PATH];
    static WCHAR program[MAX_PATH], secret[MAX_PATH], public_file[MAX_PATH], ready[MAX_PATH], command[8 * MAX_PATH + 64];
    if (swprintf(root, MAX_PATH, L"%ls%ls", temp, profile) < 0 || !path(staged, root, L"staged") ||
            !path(scratch, staged, L"scratch") || !path(source, staged, L"Main.hs") ||
            !path(program, staged, L"probe.exe") || !path(secret, root, L"private.txt") ||
            !path(public_file, root, L"packages.txt") || !path(ready, scratch, L"worker-ready") ||
            (checkout && (!path(bridge_dir, staged, L"Pi") || !path(bridge_out, bridge_dir, L"Codemode.hs"))))
        return fail("Probe path too long", 0);
    if (!CreateDirectoryW(root, NULL)) return fail("Create unique probe root", GetLastError());

    int result = 1;
    PSID sid = NULL;
    HANDLE job = NULL, in_read = NULL, in_write = NULL, out_read = NULL, out_write = NULL, descendant = NULL;
    PROCESS_INFORMATION pi = {0};
    STARTUPINFOEXW startup = { .StartupInfo = { .cb = sizeof(startup), .dwFlags = STARTF_USESTDHANDLES } };
    BOOL initialized = FALSE, has_winsock = FALSE, toolchain_granted = FALSE, drive_mapped = FALSE;
    SOCKET listener = INVALID_SOCKET;
    DWORD status;
#define CHECK(test, what) do { if (!(test)) { fail((what), GetLastError()); goto cleanup; } } while (0)
#define REQUIRE(test, what, code) do { if (!(test)) { fail((what), (code)); goto cleanup; } } while (0)
    HRESULT hr = CreateAppContainerProfile(profile, profile, L"Pi codemode feasibility probe", NULL, 0, &sid);
    REQUIRE(SUCCEEDED(hr), "Create AppContainer profile", (DWORD)hr);
    CHECK(CreateDirectoryW(staged, NULL), "Create staged directory");
    status = update_access(staged, sid, GRANT_ACCESS, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE, SUB_CONTAINERS_AND_OBJECTS_INHERIT);
    REQUIRE(status == ERROR_SUCCESS, "Grant read/execute access to staged files", status);
    CHECK(CreateDirectoryW(scratch, NULL), "Create scratch directory");
    status = update_access(scratch, sid, GRANT_ACCESS, FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD, SUB_CONTAINERS_AND_OBJECTS_INHERIT);
    REQUIRE(status == ERROR_SUCCESS, "Grant write access to scratch", status);
    status = allow_low_writes(scratch);
    REQUIRE(status == ERROR_SUCCESS, "Set inherited Low integrity label on scratch", status);
    CHECK(CopyFileW(self, program, TRUE), "Stage the probe executable");
    if (toolchain) {
        DWORD drives = GetLogicalDrives();
        CHECK(drives != 0, "List allocated drives");
        REQUIRE(!(drives & (1u << ('X' - 'A'))), "Toolchain test requires unused drive X:", ERROR_ALREADY_EXISTS);
        CHECK(DefineDosDeviceW(DDD_NO_BROADCAST_SYSTEM, TOOLCHAIN_DRIVE, toolchain), "Map the toolchain in the caller's logon session");
        drive_mapped = TRUE;
        CHECK(GetFileAttributesW(ghc) != INVALID_FILE_ATTRIBUTES, "Locate the versioned GHC executable");
        status = update_access(toolchain, sid, GRANT_ACCESS, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
            SUB_CONTAINERS_AND_OBJECTS_INHERIT);
        REQUIRE(status == ERROR_SUCCESS, "Grant read/execute on the disposable toolchain", status);
        toolchain_granted = TRUE;
    }
    if (checkout) {
        CHECK(GetFileAttributesW(package_db) != INVALID_FILE_ATTRIBUTES, "Locate the Aeson package database");
        CHECK(CreateDirectoryW(bridge_dir, NULL) && CopyFileW(bridge_in, bridge_out, TRUE) &&
            CopyFileW(fixture, source, TRUE), "Stage the repository's bridge and test fixture read-only");
    } else {
        CHECK(write_file(source, toolchain ? th_source : "source"), "Write probe source");
    }
    CHECK(write_file(secret, "private") && write_file(public_file, "all application packages"), "Write probe inputs");
    BYTE aap_sid[SECURITY_MAX_SID_SIZE];
    sid_bytes = sizeof(aap_sid);
    CHECK(CreateWellKnownSid(WinBuiltinAnyPackageSid, NULL, aap_sid, &sid_bytes), "Get All Application Packages SID");
    status = update_access(public_file, aap_sid, GRANT_ACCESS, FILE_GENERIC_READ, NO_INHERITANCE);
    REQUIRE(status == ERROR_SUCCESS, "Grant All Application Packages read access to canary", status);

    WSADATA wsa;
    status = WSAStartup(MAKEWORD(2, 2), &wsa);
    REQUIRE(status == 0, "Initialize Winsock in parent", status);
    has_winsock = TRUE;
    listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    REQUIRE(listener != INVALID_SOCKET, "Create loopback listener", (unsigned long)WSAGetLastError());
    struct sockaddr_in addr = { .sin_family = AF_INET };
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int size = sizeof(addr);
    REQUIRE(bind(listener, (struct sockaddr *)&addr, sizeof(addr)) == 0 && listen(listener, 2) == 0 &&
        getsockname(listener, (struct sockaddr *)&addr, &size) == 0, "Bind loopback listener", (unsigned long)WSAGetLastError());
    status = connect_loopback(addr.sin_port);
    REQUIRE(status == 0, "Unrestricted loopback positive control", status);

    job = CreateJobObjectW(NULL, NULL);
    CHECK(job != NULL, "Create job");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    CHECK(SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)), "Set job limits");
    SECURITY_ATTRIBUTES inheritable = { sizeof(inheritable), NULL, TRUE };
    CHECK(CreatePipe(&in_read, &in_write, &inheritable, 0) &&
        CreatePipe(&out_read, &out_write, &inheritable, 0), "Create probe pipes");
    HANDLE handles[] = { in_read, out_write };
    startup.StartupInfo.hStdInput = in_read;
    startup.StartupInfo.hStdOutput = startup.StartupInfo.hStdError = out_write;
    SIZE_T bytes = 0;
    DWORD count = lpac ? 4 : 3;
    InitializeProcThreadAttributeList(NULL, count, 0, &bytes);
    CHECK(bytes != 0, "Size process attributes");
    startup.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, bytes);
    CHECK(startup.lpAttributeList != NULL, "Allocate process attributes");
    CHECK(InitializeProcThreadAttributeList(startup.lpAttributeList, count, 0, &bytes), "Initialize process attributes");
    initialized = TRUE;
    SECURITY_CAPABILITIES caps = { .AppContainerSid = sid };
    CHECK(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &caps, sizeof(caps), NULL, NULL), "Set AppContainer token attributes");
    DWORD policy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    if (lpac) CHECK(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
        &policy, sizeof(policy), NULL, NULL), "Set less-privileged AppContainer policy");
    CHECK(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        handles, sizeof(handles), NULL, NULL), "Allowlist probe pipes");
    CHECK(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
        &job, sizeof(job), NULL, NULL), "Attach job at process creation");
    REQUIRE(swprintf(command, ARRAYSIZE(command), L"\"%ls\" --child \"%ls\" \"%ls\" \"%ls\" %u %d \"%ls\" \"%ls\" \"%ls\"",
        program, scratch, source, secret, (unsigned)ntohs(addr.sin_port), lpac, public_file, ghc, package_db) >= 0,
        "Child command line too long", 0);
    CHECK(SetEnvironmentVariableW(L"PI_WINDOWS_PROBE_SECRET", L"canary"), "Set host environment canary");
    /* CreateProcess needs profile variables to construct the AppContainer environment. */
    static WCHAR environment[6 * (MAX_PATH + 32) + 1];
    const WCHAR *names[] = { L"APPDATA", L"LOCALAPPDATA", L"SystemRoot", L"USERPROFILE", L"WINDIR" };
    WCHAR *next = environment;
    for (size_t i = 0; i < ARRAYSIZE(names); ++i) {
        int prefix = swprintf(next, 16, L"%ls=", names[i]);
        REQUIRE(prefix > 0, "Construct environment key", 0);
        next += prefix;
        len = GetEnvironmentVariableW(names[i], next, MAX_PATH);
        CHECK(len != 0 && len < MAX_PATH, "Read Windows environment prerequisite");
        next += len + 1;
        if (checkout && i == 1) {
            int extra = swprintf(next, MAX_PATH + 32, L"PI_PROBE_CHECKOUT_FILE=%ls", fixture);
            REQUIRE(extra > 0, "Set checkout fixture path", 0);
            next += extra + 1;
        }
    }
    CHECK(CreateProcessW(program, command, NULL, NULL, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
        environment, staged, &startup.StartupInfo, &pi), "Create AppContainer child");
    CloseHandle(in_read); in_read = NULL;
    CloseHandle(out_write); out_write = NULL;
    DWORD written;
    CHECK(WriteFile(in_write, "ok", 2, &written, NULL) && written == 2, "Write test input to child stdin");
    if (!checkout) { CloseHandle(in_write); in_write = NULL; }
    CHECK(ResumeThread(pi.hThread) != (DWORD)-1, "Resume AppContainer child");

    char output[4096] = {0};
    DWORD used = 0;
    unsigned long worker_pid = 0;
    BOOL replied = FALSE, worker_ready = FALSE;
    ULONGLONG deadline = GetTickCount64() + (toolchain ? GHC_DEADLINE_MS : DEADLINE_MS);
    do {
        DWORD wait = WaitForSingleObject(pi.hProcess, 20);
        CHECK(wait == WAIT_OBJECT_0 || wait == WAIT_TIMEOUT, "Wait for probe child");
        DWORD available;
        if (PeekNamedPipe(out_read, NULL, 0, NULL, &available, NULL) && available > 0) {
            DWORD remaining = sizeof(output) - 1 - used, got;
            REQUIRE(remaining != 0, "Probe output too large", 0);
            CHECK(ReadFile(out_read, output + used, available < remaining ? available : remaining,
                &got, NULL), "Read probe stdout");
            used += got;
            if (checkout && !replied && strchr(output, '\n') && strstr(output, "\"op\":\"call\"") &&
                    strstr(output, "\"name\":\"echo\"") && strstr(output, "\"probe\":42")) {
                const char reply[] = "{\"value\":{\"reply\":7}}\n";
                CHECK(WriteFile(in_write, reply, sizeof(reply) - 1, &written, NULL) && written == sizeof(reply) - 1,
                    "Send protocol reply to Pi.Codemode");
                replied = TRUE;
            }
            const char *line = strstr(output, "worker:");
            if (line && strchr(line, '\n')) sscanf(line, "worker:%lu", &worker_pid);
        }
        worker_ready = worker_pid != 0 && (checkout ? replied && strstr(output, "\"name\":\"wait\"") != NULL
            : GetFileAttributesW(ready) != INVALID_FILE_ATTRIBUTES);
        if (worker_ready) break;
        if (wait == WAIT_OBJECT_0) {
            DWORD exit_code;
            CHECK(GetExitCodeProcess(pi.hProcess, &exit_code), "Get AppContainer child exit code");
            if (used > 0) fprintf(stderr, "Sandbox child output: %s", output);
            REQUIRE(FALSE, "AppContainer child exited before worker became ready", exit_code);
        }
    } while (GetTickCount64() < deadline);
    if (!worker_ready) {
        fprintf(stderr, "Sandbox child output (pid %lu, worker %lu): %s\n", pi.dwProcessId, worker_pid, output);
        REQUIRE(FALSE, "Worker did not report readiness before deadline", WAIT_TIMEOUT);
    }
    if (checkout) {
        REQUIRE(strstr(output, "\"value\":\"bridge-compile-runtime-ok\"") && strstr(output, "\"value\":\"\xce\xbb\""),
            "Expected the bridge reply, UTF-8 output and isolation checks to pass", 0);
    } else {
        REQUIRE(!toolchain || strstr(output, "th-and-runtime-ok") != NULL, "Expected the GHC smoke test to pass", 0);
    }
    descendant = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, worker_pid);
    CHECK(descendant != NULL, "Open worker for cancellation check");
    BOOL in_job;
    CHECK(IsProcessInJob(descendant, job, &in_job), "Query worker job membership");
    REQUIRE(in_job && WaitForSingleObject(descendant, 0) == WAIT_TIMEOUT &&
        WaitForSingleObject(pi.hProcess, 0) == WAIT_TIMEOUT, "Expected both processes still alive in job", 0);
    CHECK(CloseHandle(job), "Close job on cancellation");
    job = NULL;
    REQUIRE(WaitForSingleObject(pi.hProcess, DEADLINE_MS) == WAIT_OBJECT_0 &&
        WaitForSingleObject(descendant, DEADLINE_MS) == WAIT_OBJECT_0, "Process survived job closure", WAIT_TIMEOUT);
    result = 0;

cleanup:
    if (job) {
        /* Let kernel job closure kill the hierarchy, including on the error path. */
        CloseHandle(job);
    }
    if (pi.hProcess) { WaitForSingleObject(pi.hProcess, DEADLINE_MS); CloseHandle(pi.hProcess); }
    if (pi.hThread) CloseHandle(pi.hThread);
    if (descendant) CloseHandle(descendant);
    if (initialized) DeleteProcThreadAttributeList(startup.lpAttributeList);
    if (startup.lpAttributeList) HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
    if (in_read) CloseHandle(in_read);
    if (in_write) CloseHandle(in_write);
    if (out_read) CloseHandle(out_read);
    if (out_write) CloseHandle(out_write);
    if (listener != INVALID_SOCKET) closesocket(listener);
    if (has_winsock) WSACleanup();
    if (drive_mapped && !DefineDosDeviceW(DDD_NO_BROADCAST_SYSTEM | DDD_EXACT_MATCH_ON_REMOVE | DDD_REMOVE_DEFINITION,
            TOOLCHAIN_DRIVE, toolchain)) result = fail("Remove the temporary drive mapping", GetLastError());
    if (toolchain_granted) {
        status = update_access(toolchain, sid, REVOKE_ACCESS, 0, NO_INHERITANCE);
        if (status != ERROR_SUCCESS) result = fail("Revoke temporary toolchain read access", status);
    }
    if (sid) {
        FreeSid(sid);
        hr = DeleteAppContainerProfile(profile);
        if (FAILED(hr)) result = fail("Delete temporary AppContainer profile", (DWORD)hr);
    }
    if (toolchain) {
        const WCHAR *names[] = { L"Main.hi", L"Main.o", L"Main.dyn_hi", L"Main.dyn_o", L"smoke.exe",
            L"Pi\\Codemode.hi", L"Pi\\Codemode.o", L"Pi\\Codemode.dyn_hi", L"Pi\\Codemode.dyn_o" };
        for (size_t i = 0; i < ARRAYSIZE(names); ++i) {
            WCHAR file[MAX_PATH];
            if (path(file, scratch, names[i])) DeleteFileW(file);
        }
    }
    DeleteFileW(ready);
    DeleteFileW(program);
    DeleteFileW(source);
    DeleteFileW(secret);
    DeleteFileW(public_file);
    if (checkout) {
        WCHAR compiled_dir[MAX_PATH];
        if (path(compiled_dir, scratch, L"Pi")) RemoveDirectoryW(compiled_dir);
        DeleteFileW(bridge_out);
        RemoveDirectoryW(bridge_dir);
    }
    RemoveDirectoryW(scratch);
    RemoveDirectoryW(staged);
    if (!RemoveDirectoryW(root)) result = fail("Delete temporary probe directory", GetLastError());
    if (result == 0) {
        if (checkout) puts("PASS (bridge): Pi.Codemode round-trip, UTF-8 output, private/checkout read denial, and cancelled Haskell tool wait");
        else if (toolchain) puts("PASS (GHC): Template Haskell compiled and executed; both phases denied access to the private file");
        if (strstr(output, "network:") != NULL) puts("LPAC: Winsock could not initialize; no loopback connection attempted");
        else puts("TCP loopback connection blocked");
        printf("PASS (%s): token, read-only source, scratch write, private-file denial, clean environment, pipes and job tree cleanup\n",
            lpac ? "LPAC" : "AppContainer");
    }
    return result;
}

int wmain(int argc, WCHAR **argv) {
    if (argc == 10 && wcscmp(argv[1], L"--child") == 0) return child(argv);
    if (argc == 3 && wcscmp(argv[1], L"--worker") == 0) return worker(argv[2]);
    if (argc == 1) return parent(FALSE, NULL, NULL, NULL, NULL);
    if (argc == 2 && wcscmp(argv[1], L"--lpac") == 0) return parent(TRUE, NULL, NULL, NULL, NULL);
    if (argc == 4 && wcscmp(argv[1], L"--ghc") == 0) return parent(FALSE, argv[2], argv[3], NULL, NULL);
    if (argc == 6 && wcscmp(argv[1], L"--bridge") == 0) return parent(FALSE, argv[2], argv[3], argv[4], argv[5]);
    fprintf(stderr, "Usage: windows-sandbox-probe.exe [--lpac | --ghc <disposable bindist> <version> |\n"
        "       --bridge <disposable bindist> <version> <Cabal store entry> <checkout>]\n");
    return 1;
}
