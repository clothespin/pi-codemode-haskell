/* Interactive Windows x64 launcher. Both GHC and its output stay in one LPAC job. */
#define _WIN32_WINNT 0x0a00
#include <windows.h>
#include <aclapi.h>
#include <ntsecapi.h>
#include <sddl.h>
#include <userenv.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

#define CLEANUP_MS 5000

static int fail(const char *message, DWORD code) {
    fprintf(stderr, "sandbox: %s (0x%08lx)\n", message, code);
    return 125;
}

static BOOL path(WCHAR out[MAX_PATH], const WCHAR *left, const WCHAR *right);

/*
 * Every worker using the same prepared compiler shares one session-local
 * drive mapping. The compiler tree is read-only, so no per-worker copies or
 * subdirectories are needed on the drive; staged inputs and scratch stay in
 * each worker's private temporary subdirectory. Live workers hold per-worker
 * lease files (delete-on-close, protected by the setup mutex) so the last
 * worker removes the shared drive mapping. Prefer X: when free to keep
 * diagnostics stable, then another free letter. The caller holds the setup
 * mutex, so two launchers cannot pick the same letter.
 */
static const WCHAR *strip_device_prefix(const WCHAR *target) {
    if (wcsncmp(target, L"\\??\\", 4) == 0) return target + 4;
    if (wcsncmp(target, L"\\\\?\\", 4) == 0) return target + 4;
    return target;
}

static size_t trimmed_path_length(const WCHAR *target) {
    size_t length = wcslen(target);
    while (length > 3 && target[length - 1] == L'\\') --length;
    return length;
}

static BOOL same_path(const WCHAR *left, const WCHAR *right) {
    left = strip_device_prefix(left);
    right = strip_device_prefix(right);
    size_t left_len = trimmed_path_length(left), right_len = trimmed_path_length(right);
    return left_len == right_len && CompareStringOrdinal(left, (int)left_len, right, (int)right_len, TRUE) == CSTR_EQUAL;
}

static BOOL drive_matches(const WCHAR *drive, const WCHAR *runtime) {
    WCHAR target[MAX_PATH + 16];
    target[ARRAYSIZE(target) - 1] = 0;
    if (!QueryDosDeviceW(drive, target, ARRAYSIZE(target))) return FALSE;
    target[ARRAYSIZE(target) - 1] = 0;
    return same_path(target, runtime);
}

static BOOL acquire_toolchain_drive(const WCHAR *runtime, WCHAR drive[3]) {
    const WCHAR *candidates = L"XZYWVUTSRQPONMLKJIHGFED";
    // Reuse the mapping already serving this compiler before allocating another.
    for (const WCHAR *letter = candidates; *letter; ++letter) {
        drive[0] = *letter;
        drive[1] = L':';
        drive[2] = 0;
        if (drive_matches(drive, runtime)) return TRUE;
    }
    DWORD mask = GetLogicalDrives();
    if (!mask) return FALSE;
    for (const WCHAR *letter = candidates; *letter; ++letter) {
        if (mask & (1u << (*letter - L'A'))) continue;
        drive[0] = *letter;
        drive[1] = L':';
        drive[2] = 0;
        if (DefineDosDeviceW(DDD_NO_BROADCAST_SYSTEM, drive, runtime)) return TRUE;
        DWORD error = GetLastError();
        if (error != ERROR_ALREADY_EXISTS) return FALSE;
        SetLastError(ERROR_ALREADY_EXISTS);
    }
    SetLastError(ERROR_ALREADY_EXISTS);
    return FALSE;
}

static unsigned long long runtime_key(const WCHAR *runtime) {
    runtime = strip_device_prefix(runtime);
    size_t length = trimmed_path_length(runtime);
    unsigned long long hash = 1469598103934665603ULL;
    for (size_t i = 0; i < length; ++i) {
        WCHAR c = runtime[i];
        if (c >= L'A' && c <= L'Z') c = (WCHAR)(c + (L'a' - L'A'));
        hash ^= (unsigned)(c & 0xff);
        hash *= 1099511628211ULL;
        hash ^= (unsigned)((c >> 8) & 0xff);
        hash *= 1099511628211ULL;
    }
    return hash;
}

static DWORD ensure_directory(const WCHAR *dir) {
    DWORD attrs = GetFileAttributesW(dir);
    if (attrs != INVALID_FILE_ATTRIBUTES)
        return (attrs & FILE_ATTRIBUTE_DIRECTORY) ? ERROR_SUCCESS : ERROR_DIRECTORY;
    if (CreateDirectoryW(dir, NULL)) return ERROR_SUCCESS;
    DWORD error = GetLastError();
    if (error != ERROR_ALREADY_EXISTS) return error;
    attrs = GetFileAttributesW(dir);
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) ? ERROR_SUCCESS : ERROR_DIRECTORY;
}

/* MS-DOS drive mappings are scoped to the token's logon session AuthenticationId. */
static BOOL logon_session_id(WCHAR out[17]) {
    HANDLE token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return FALSE;
    TOKEN_STATISTICS stats;
    DWORD length = 0;
    BOOL ok = GetTokenInformation(token, TokenStatistics, &stats, sizeof(stats), &length);
    DWORD error = GetLastError();
    CloseHandle(token);
    if (!ok || length != sizeof(stats)) { SetLastError(error); return FALSE; }
    if (swprintf(out, 17, L"%08lx%08lx", (unsigned long)stats.AuthenticationId.HighPart,
            (unsigned long)stats.AuthenticationId.LowPart) != 16) {
        SetLastError(ERROR_INVALID_DATA);
        return FALSE;
    }
    return TRUE;
}

static BOOL create_lease(const WCHAR *dir, WCHAR lease_path[MAX_PATH], WCHAR lease_name[80], HANDLE *lease) {
    GUID id;
    if (!RtlGenRandom(&id, sizeof(id))) return FALSE;
    if (swprintf(lease_name, 80, L"lease-%08lx%04x%04x%02x%02x%02x%02x%02x%02x%02x%02x.lease",
            id.Data1, id.Data2, id.Data3, id.Data4[0], id.Data4[1], id.Data4[2], id.Data4[3],
            id.Data4[4], id.Data4[5], id.Data4[6], id.Data4[7]) < 0) {
        SetLastError(ERROR_FILENAME_EXCED_RANGE);
        return FALSE;
    }
    if (!path(lease_path, dir, lease_name)) return FALSE;
    HANDLE handle = CreateFileW(lease_path, DELETE | SYNCHRONIZE | GENERIC_READ | GENERIC_WRITE, 0, NULL,
        CREATE_NEW, FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE, NULL);
    if (handle == INVALID_HANDLE_VALUE) return FALSE;
    *lease = handle;
    return TRUE;
}

static BOOL has_other_leases(const WCHAR *dir, const WCHAR *own_name, BOOL *other) {
    WCHAR pattern[MAX_PATH];
    if (!path(pattern, dir, L"*")) return FALSE;
    WIN32_FIND_DATAW entry;
    HANDLE scan = FindFirstFileW(pattern, &entry);
    if (scan == INVALID_HANDLE_VALUE) {
        DWORD error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) {
            *other = FALSE;
            return TRUE;
        }
        SetLastError(error);
        return FALSE;
    }
    BOOL found = FALSE;
    do {
        size_t length = wcslen(entry.cFileName);
        BOOL is_lease = length > 6 && wcscmp(entry.cFileName + length - 6, L".lease") == 0;
        if (is_lease && (!own_name || CompareStringOrdinal(entry.cFileName, -1, own_name, -1, TRUE) != CSTR_EQUAL)) {
            found = TRUE;
            break;
        }
    } while (FindNextFileW(scan, &entry));
    DWORD error = GetLastError();
    FindClose(scan);
    if (!found && error != ERROR_NO_MORE_FILES) {
        SetLastError(error);
        return FALSE;
    }
    *other = found;
    return TRUE;
}

/*
 * Wait for the short-lived setup mutex while still noticing a cancelled or
 * exited host. The mutex no longer spans a worker's lifetime.
 */
static BOOL lock_setup(HANDLE mutex, HANDLE owner, const WCHAR *cancel, DWORD timeout_ms) {
    ULONGLONG deadline = GetTickCount64() + timeout_ms;
    for (;;) {
        DWORD wait = WaitForSingleObject(mutex, 20);
        if (wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED) return TRUE;
        if (wait != WAIT_TIMEOUT) return FALSE;
        if (WaitForSingleObject(owner, 0) == WAIT_OBJECT_0 ||
            GetFileAttributesW(cancel) != INVALID_FILE_ATTRIBUTES) {
            SetLastError(ERROR_CANCELLED);
            return FALSE;
        }
        if (GetTickCount64() >= deadline) {
            SetLastError(ERROR_TIMEOUT);
            return FALSE;
        }
    }
}

static BOOL path(WCHAR out[MAX_PATH], const WCHAR *left, const WCHAR *right) {
    if (swprintf(out, MAX_PATH, L"%ls\\%ls", left, right) >= 0) return TRUE;
    SetLastError(ERROR_FILENAME_EXCED_RANGE);
    return FALSE;
}

static BOOL local_acl_volume(const WCHAR *name) {
    WCHAR volume[MAX_PATH];
    DWORD flags;
    if (!GetVolumePathNameW(name, volume, ARRAYSIZE(volume)) ||
        !GetVolumeInformationW(volume, NULL, 0, NULL, NULL, &flags, NULL, 0)) return FALSE;
    if (GetDriveTypeW(volume) == DRIVE_FIXED && (flags & FILE_PERSISTENT_ACLS)) return TRUE;
    SetLastError(ERROR_NOT_SUPPORTED);
    return FALSE;
}

static DWORD access_rule(WCHAR *name, PSID sid, ACCESS_MODE mode, DWORD rights) {
    PSECURITY_DESCRIPTOR sd = NULL;
    PACL current = NULL, updated = NULL;
    DWORD rc = GetNamedSecurityInfoW(name, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
        NULL, NULL, &current, NULL, &sd);
    if (rc == ERROR_SUCCESS) {
        EXPLICIT_ACCESSW ace = {0};
        ace.grfAccessPermissions = rights;
        ace.grfAccessMode = mode;
        ace.grfInheritance = mode == REVOKE_ACCESS ? NO_INHERITANCE : SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        BuildTrusteeWithSidW(&ace.Trustee, sid);
        rc = SetEntriesInAclW(1, &ace, current, &updated);
        if (rc == ERROR_SUCCESS)
            rc = SetNamedSecurityInfoW(name, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL, NULL, updated, NULL);
    }
    LocalFree(updated);
    LocalFree(sd);
    return rc;
}

static DWORD low_label(WCHAR *name) {
    PSECURITY_DESCRIPTOR sd = NULL;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(L"S:(ML;OICI;NW;;;LW)", SDDL_REVISION_1, &sd, NULL))
        return GetLastError();
    PACL label = NULL;
    BOOL present, defaulted;
    DWORD rc = ERROR_INVALID_SECURITY_DESCR;
    if (GetSecurityDescriptorSacl(sd, &present, &label, &defaulted) && present)
        rc = SetNamedSecurityInfoW(name, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, NULL, NULL, NULL, label);
    LocalFree(sd);
    return rc;
}

/* Traversal is for the prepared runtime (reject links) or for stopped-job scratch (delete links, not targets). */
static DWORD directory_tree(const WCHAR *dir, BOOL remove) {
    DWORD attrs = GetFileAttributesW(dir);
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        DWORD rc = GetLastError();
        return remove && (rc == ERROR_FILE_NOT_FOUND || rc == ERROR_PATH_NOT_FOUND) ? ERROR_SUCCESS : rc;
    }
    if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) {
        if (!remove) return ERROR_REPARSE_TAG_INVALID;
        return RemoveDirectoryW(dir) ? ERROR_SUCCESS : GetLastError();
    }
    WCHAR name[MAX_PATH];
    if (!path(name, dir, L"*")) return GetLastError();
    WIN32_FIND_DATAW entry;
    HANDLE scan = FindFirstFileW(name, &entry);
    if (scan == INVALID_HANDLE_VALUE) {
        DWORD rc = GetLastError();
        if (rc != ERROR_FILE_NOT_FOUND) return rc;
    } else {
        DWORD rc = ERROR_SUCCESS;
        do {
            if (wcscmp(entry.cFileName, L".") == 0 || wcscmp(entry.cFileName, L"..") == 0) continue;
            if (!path(name, dir, entry.cFileName)) { rc = GetLastError(); break; }
            if (!remove && (entry.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) rc = ERROR_REPARSE_TAG_INVALID;
            else if (entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) rc = directory_tree(name, remove);
            else if (remove && !DeleteFileW(name)) rc = GetLastError();
            if (rc != ERROR_SUCCESS) break;
        } while (FindNextFileW(scan, &entry));
        if (rc == ERROR_SUCCESS && GetLastError() != ERROR_NO_MORE_FILES) rc = GetLastError();
        FindClose(scan);
        if (rc != ERROR_SUCCESS) return rc;
    }
    return !remove || RemoveDirectoryW(dir) ? ERROR_SUCCESS : GetLastError();
}

static BOOL private_environment(WCHAR env[8 * (MAX_PATH + 16) + 1], const WCHAR *scratch, const WCHAR *drive) {
    const WCHAR *names[] = { L"APPDATA", L"LOCALAPPDATA", L"SystemRoot", L"TEMP", L"TMP", L"USERPROFILE", L"WINDIR" };
    WCHAR *p = env;
    for (size_t i = 0; i < ARRAYSIZE(names); ++i) {
        int n = swprintf(p, 16, L"%ls=", names[i]);
        if (n <= 0) return FALSE;
        p += n;
        if (i == 3 || i == 4) {
            n = swprintf(p, MAX_PATH, L"%ls", scratch);
            if (n <= 0) return FALSE;
        } else {
            DWORD len = GetEnvironmentVariableW(names[i], p, MAX_PATH);
            if (len == 0 || len >= MAX_PATH) return FALSE;
            n = (int)len;
        }
        p += n + 1;
    }
    int n = swprintf(p, 32, L"PI_HASKELL_DRIVE=%ls", drive);
    if (n <= 0) return FALSE;
    p += n + 1;
    *p = 0;
    return TRUE;
}

static BOOL duplicate_pipe(DWORD id, HANDLE *out) {
    HANDLE input = GetStdHandle(id), self = GetCurrentProcess();
    if (GetFileType(input) != FILE_TYPE_PIPE) { SetLastError(ERROR_INVALID_HANDLE); return FALSE; }
    return DuplicateHandle(self, input, self, out, 0, TRUE, DUPLICATE_SAME_ACCESS);
}

static BOOL appcontainer_token(void) {
    HANDLE token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return FALSE;
    DWORD value = 0, size;
    BOOL ok = GetTokenInformation(token, TokenIsAppContainer, &value, sizeof(value), &size);
    CloseHandle(token);
    return ok && value != 0;
}

static int worker(const WCHAR *scratch, const WCHAR *source, const WCHAR *ghc, const WCHAR *db, BOOL interactive) {
    if (!appcontainer_token()) return fail("worker requires an AppContainer", ERROR_ACCESS_DENIED);
    if (wcslen(ghc) < 4 || ghc[1] != L':' || ghc[2] != L'\\' || ghc[0] < L'A' || ghc[0] > L'Z')
        return fail("invalid compiler path", ERROR_INVALID_PARAMETER);
    WCHAR drive[3] = { ghc[0], L':', L'\0' };
    WCHAR executable[MAX_PATH], command[6 * MAX_PATH + 512];
    STARTUPINFOW startup = { .cb = sizeof(startup), .dwFlags = STARTF_USESTDHANDLES };
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    if (interactive) {
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        int n = swprintf(command, ARRAYSIZE(command),
            L"\"%ls\" -B%ls\\lib -ignore-dot-ghci -package-env - -package-db \"%ls\" -package aeson -i.. --interactive",
            ghc, drive, db);
        if (n < 0) return fail("interactive command line too long", ERROR_FILENAME_EXCED_RANGE);
        PROCESS_INFORMATION process;
        if (!CreateProcessW(ghc, command, NULL, NULL, TRUE, CREATE_NO_WINDOW,
                NULL, scratch, &startup, &process)) return fail("start GHCi", GetLastError());
        CloseHandle(process.hThread);
        DWORD status = WaitForSingleObject(process.hProcess, INFINITE), code = 0;
        BOOL got_status = status == WAIT_OBJECT_0 && GetExitCodeProcess(process.hProcess, &code);
        DWORD error = GetLastError();
        CloseHandle(process.hProcess);
        if (!got_status) return fail("read GHCi exit status", error);
        if (code != 0) {
            fprintf(stderr, "GHCi exited 0x%08lx\n", code);
            return 1;
        }
        return 0;
    }
    if (!path(executable, scratch, L"run.exe")) return fail("resolve script executable", GetLastError());
    /* GHC diagnostics must not be consumed as protocol frames. */
    startup.hStdOutput = startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    for (int compile = 1; compile >= 0; --compile) {
        int n = compile ? swprintf(command, ARRAYSIZE(command),
            L"\"%ls\" -B%ls\\lib -v0 -i.. -tmpdir . -outputdir . -no-user-package-db -package-env - -package-db \"%ls\" -package aeson -o run.exe \"%ls\"",
            ghc, drive, db, source) : swprintf(command, ARRAYSIZE(command), L"\"%ls\"", executable);
        if (n < 0) return fail("script command line too long", ERROR_FILENAME_EXCED_RANGE);
        if (!compile) startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        PROCESS_INFORMATION process;
        if (!CreateProcessW(compile ? ghc : executable, command, NULL, NULL, TRUE, CREATE_NO_WINDOW,
                NULL, scratch, &startup, &process)) return fail(compile ? "start GHC" : "start Haskell script", GetLastError());
        CloseHandle(process.hThread);
        DWORD status = WaitForSingleObject(process.hProcess, INFINITE), code = 0;
        BOOL got_status = status == WAIT_OBJECT_0 && GetExitCodeProcess(process.hProcess, &code);
        DWORD error = GetLastError();
        CloseHandle(process.hProcess);
        if (!got_status) return fail("read Haskell exit status", error);
        if (code != 0) {
            fprintf(stderr, "%s exited 0x%08lx\n", compile ? "GHC" : "Haskell script", code);
            return 1;
        }
    }
    return 0;
}

static BOOL drain_job(HANDLE job) {
    if (!TerminateJobObject(job, ERROR_CANCELLED)) return FALSE;
    ULONGLONG deadline = GetTickCount64() + CLEANUP_MS;
    do {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof(info), NULL)) return FALSE;
        if (!info.ActiveProcesses) return TRUE;
        Sleep(20);
    } while (GetTickCount64() < deadline);
    SetLastError(WAIT_TIMEOUT);
    return FALSE;
}

static int launch(WCHAR *input, WCHAR *bridge, WCHAR *runtime, WCHAR *version, WCHAR *store, DWORD host_pid, BOOL interactive, const WCHAR *work_root) {
    DWORD session;
    USEROBJECTFLAGS flags;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &session) || !session ||
        !GetUserObjectInformationW(GetProcessWindowStation(), UOI_FLAGS, &flags, sizeof(flags), NULL) || !(flags.dwFlags & WSF_VISIBLE))
        return fail("native Windows requires an interactive desktop (not SSH or Session 0)", ERROR_NOT_SUPPORTED);
    BYTE admin_sid[SECURITY_MAX_SID_SIZE];
    DWORD size = sizeof(admin_sid);
    BOOL admin;
    if (!CreateWellKnownSid(WinBuiltinAdministratorsSid, NULL, admin_sid, &size) ||
        !CheckTokenMembership(NULL, admin_sid, &admin) || admin)
        return fail("run Pi as a standard user", ERROR_ACCESS_DENIED);

    static WCHAR temp[MAX_PATH], root[MAX_PATH], staged[MAX_PATH], scratch[MAX_PATH], self[MAX_PATH], program[MAX_PATH];
    static WCHAR source[MAX_PATH], module_dir[MAX_PATH], module[MAX_PATH], ghc[MAX_PATH], db[MAX_PATH], cancel[MAX_PATH];
    WCHAR profile[64], prefix[32], drive[3] = {0}, logon[17] = {0};
    WCHAR lease_dir[MAX_PATH] = {0}, lease_path[MAX_PATH] = {0}, lease_name[80] = {0};
    DWORD len = GetTempPathW(ARRAYSIZE(temp), temp), self_len = GetModuleFileNameW(NULL, self, ARRAYSIZE(self));
    unsigned long long key = runtime_key(runtime);
    if (!logon_session_id(logon)) return fail("identify Windows logon session", GetLastError());
    int n = swprintf(prefix, ARRAYSIZE(prefix), L"ghc-%ls", version);
    if (n <= 4 || wcsspn(version, L"0123456789.") != wcslen(version) || wcsncmp(store, prefix, (size_t)n) != 0 ||
        (store[n] && (store[n] != L'-' || !store[n + 1] || wcsspn(store + n + 1, L"0123456789abcdef") != wcslen(store + n + 1))))
        return fail("invalid prepared compiler version or store", ERROR_INVALID_PARAMETER);
    GUID id;
    if (!host_pid || !RtlGenRandom(&id, sizeof(id)) || !len || len >= ARRAYSIZE(temp) || !self_len || self_len >= ARRAYSIZE(self) ||
        swprintf(profile, ARRAYSIZE(profile), L"PiHaskell-%08lx%04x%04x%02x%02x%02x%02x%02x%02x%02x%02x",
            id.Data1, id.Data2, id.Data3, id.Data4[0], id.Data4[1], id.Data4[2], id.Data4[3],
            id.Data4[4], id.Data4[5], id.Data4[6], id.Data4[7]) < 0 ||
        swprintf(root, MAX_PATH, L"%ls%ls", interactive && work_root ? work_root : temp, interactive && work_root ? L"" : profile) < 0 ||
        wcslen(root) >= MAX_PATH - 32 || !path(staged, root, L"input") ||
        !path(scratch, staged, L"scratch") || !path(program, staged, L"sandbox.exe") || !path(source, staged, L"Main.hs") ||
        !path(module_dir, staged, L"Pi") || !path(module, module_dir, L"Codemode.hs") ||
        swprintf(lease_dir, MAX_PATH, L"%lsPiCodemodeHaskell-%ls-%08lx%08lx", temp, logon,
            (unsigned long)(key >> 32), (unsigned long)(key & 0xffffffffULL)) < 0 ||
        wcslen(lease_dir) >= MAX_PATH - 64 ||
        swprintf(cancel, MAX_PATH, L"%ls.cancel", input) < 0) return fail("resolve sandbox paths", ERROR_INVALID_PARAMETER);

    DWORD rc = ERROR_SUCCESS;
    int result = 125;
    BOOL mapped = FALSE, granted = FALSE, created = FALSE, initialized = FALSE, owns_mutex = FALSE, drained;
    PSID sid = NULL, *cap_groups = NULL, *cap_sids = NULL;
    DWORD cap_group_count = 0, cap_count = 0;
    HANDLE owner = NULL, mutex = NULL, job = NULL, lease = NULL, pipes[3] = {0};
    PROCESS_INFORMATION pi = {0};
    HRESULT hr = S_OK;
    STARTUPINFOEXW startup = { .StartupInfo = { .cb = sizeof(startup), .dwFlags = STARTF_USESTDHANDLES } };
#define EXPECT(test, message, code) do { if (!(test)) { fail((message), (code)); goto done; } } while (0)
#define CHECK(test, message) EXPECT(test, message, GetLastError())
    CHECK(local_acl_volume(temp) && local_acl_volume(runtime), "runtime and scratch must be on local drives with persistent ACLs");
    DWORD attrs = GetFileAttributesW(runtime);
    EXPECT(attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) && !(attrs & FILE_ATTRIBUTE_REPARSE_POINT),
        "prepared runtime must be a local directory, not a reparse point", ERROR_DIRECTORY);
    rc = directory_tree(runtime, FALSE);
    EXPECT(rc == ERROR_SUCCESS, "prepared compiler tree contains a reparse point or an inaccessible entry", rc);

    CHECK(CreateDirectoryW(root, NULL), "create sandbox root");
    created = TRUE;
    hr = CreateAppContainerProfile(profile, profile, L"Pi Haskell", NULL, 0, &sid);
    EXPECT(SUCCEEDED(hr), "create temporary AppContainer profile", (DWORD)hr);
    CHECK(CreateDirectoryW(staged, NULL), "create read-only input directory");
    rc = access_rule(staged, sid, GRANT_ACCESS, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE);
    EXPECT(rc == ERROR_SUCCESS, "grant input read access", rc);
    CHECK(CreateDirectoryW(scratch, NULL), "create sandbox scratch directory");
    rc = access_rule(scratch, sid, GRANT_ACCESS, FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD);
    EXPECT(rc == ERROR_SUCCESS, "grant scratch write access", rc);
    rc = low_label(scratch);
    EXPECT(rc == ERROR_SUCCESS, "label scratch Low integrity", rc);
    if (*bridge) {
        CHECK(CreateDirectoryW(module_dir, NULL) && CopyFileW(bridge, module, TRUE), "stage Haskell bridge input");
    }
    CHECK(CopyFileW(input, source, TRUE) && CopyFileW(self, program, TRUE), "stage Haskell inputs and sandbox worker");

    owner = OpenProcess(SYNCHRONIZE, FALSE, host_pid);
    CHECK(owner, "watch Pi process");
    mutex = CreateMutexW(NULL, FALSE, L"Local\\PiCodemodeHaskellToolchainSetup");
    CHECK(mutex, "serialize temporary toolchain setup");
    if (!lock_setup(mutex, owner, cancel, 120000)) {
        if (GetLastError() == ERROR_TIMEOUT) fail("wait for temporary toolchain setup", ERROR_TIMEOUT);
        goto done;
    }
    owns_mutex = TRUE;
    rc = ensure_directory(lease_dir);
    EXPECT(rc == ERROR_SUCCESS, "prepare toolchain lease directory", rc);
    CHECK(create_lease(lease_dir, lease_path, lease_name, &lease), "create toolchain worker lease");
    CHECK(acquire_toolchain_drive(runtime, drive), "map prepared compiler");
    mapped = TRUE;
    EXPECT(swprintf(ghc, MAX_PATH, L"%ls\\bin\\ghc-%ls.exe", drive, version) > 0 &&
        swprintf(db, MAX_PATH, L"%ls\\pi-deps\\%ls\\package.db", drive, store) > 0,
        "resolve mapped compiler paths", ERROR_FILENAME_EXCED_RANGE);
    CHECK(GetFileAttributesW(ghc) != INVALID_FILE_ATTRIBUTES && GetFileAttributesW(db) != INVALID_FILE_ATTRIBUTES,
        "prepared compiler or Cabal package database is missing");
    rc = access_rule(runtime, sid, GRANT_ACCESS, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE);
    EXPECT(rc == ERROR_SUCCESS, "grant prepared compiler read access", rc);
    granted = TRUE;
    // The shared mapping and this worker's ACL entry are now protected by its
    // lease; another Pi or Roam session can set up or clean up concurrently.
    ReleaseMutex(mutex);
    owns_mutex = FALSE;

    job = CreateJobObjectW(NULL, NULL);
    CHECK(job, "create sandbox job");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_JOB_MEMORY |
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    if (!interactive) limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_TIME;
    limits.JobMemoryLimit = (SIZE_T)2 * 1024 * 1024 * 1024;
    limits.BasicLimitInformation.ActiveProcessLimit = 32;
    limits.BasicLimitInformation.PerJobUserTimeLimit.QuadPart = 30LL * 10000000;
    CHECK(SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)), "set sandbox job limits");
    CHECK(duplicate_pipe(STD_INPUT_HANDLE, &pipes[0]) && duplicate_pipe(STD_OUTPUT_HANDLE, &pipes[1]) &&
        duplicate_pipe(STD_ERROR_HANDLE, &pipes[2]), "duplicate Pi protocol pipes");
    startup.StartupInfo.hStdInput = pipes[0];
    startup.StartupInfo.hStdOutput = pipes[1];
    startup.StartupInfo.hStdError = pipes[2];
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(NULL, 4, 0, &bytes);
    CHECK(bytes, "size process attribute list");
    startup.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, bytes);
    EXPECT(startup.lpAttributeList, "allocate process attribute list", ERROR_OUTOFMEMORY);
    CHECK(InitializeProcThreadAttributeList(startup.lpAttributeList, 4, 0, &bytes), "initialize process attribute list");
    initialized = TRUE;
    CHECK(DeriveCapabilitySidsFromName(L"registryRead", &cap_groups, &cap_group_count, &cap_sids, &cap_count), "derive registryRead");
    EXPECT(cap_count == 1, "expected one registryRead SID", ERROR_INVALID_DATA);
    SID_AND_ATTRIBUTES registry = { cap_sids[0], SE_GROUP_ENABLED };
    SECURITY_CAPABILITIES caps = { .AppContainerSid = sid, .Capabilities = &registry, .CapabilityCount = 1 };
    DWORD opt_out = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    CHECK(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &caps, sizeof(caps), NULL, NULL), "set AppContainer SID and capability");
    CHECK(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
        &opt_out, sizeof(opt_out), NULL, NULL), "require less-privileged AppContainer");
    CHECK(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        pipes, sizeof(pipes), NULL, NULL), "allowlist Pi protocol pipes");
    CHECK(UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
        &job, sizeof(job), NULL, NULL), "attach sandbox job at process creation");
    static WCHAR environment[8 * (MAX_PATH + 16) + 1], command[6 * MAX_PATH + 32];
    CHECK(private_environment(environment, scratch, drive), "construct minimal sandbox environment");
    EXPECT(swprintf(command, ARRAYSIZE(command), interactive ? L"\"%ls\" --worker --interactive \"%ls\" \"%ls\" \"%ls\" \"%ls\"" : L"\"%ls\" --worker \"%ls\" \"%ls\" \"%ls\" \"%ls\"",
        program, scratch, source, ghc, db) > 0, "format worker command line", ERROR_FILENAME_EXCED_RANGE);
    if (WaitForSingleObject(owner, 0) == WAIT_OBJECT_0 || GetFileAttributesW(cancel) != INVALID_FILE_ATTRIBUTES) goto done;
    CHECK(CreateProcessW(program, command, NULL, NULL, TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW |
        CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, environment, staged, &startup.StartupInfo, &pi), "start LPAC worker");
    CHECK(ResumeThread(pi.hThread) != (DWORD)-1, "resume LPAC worker");
    HANDLE wait_for[] = {pi.hProcess, owner};
    ULONGLONG deadline = GetTickCount64() + 120000;
    for (;;) {
        DWORD wait = WaitForMultipleObjects(ARRAYSIZE(wait_for), wait_for, FALSE, 20);
        if (wait == WAIT_OBJECT_0) {
            DWORD code;
            CHECK(GetExitCodeProcess(pi.hProcess, &code), "read LPAC worker exit status");
            result = (int)code;
            break;
        }
        if (wait == WAIT_OBJECT_0 + 1 || GetFileAttributesW(cancel) != INVALID_FILE_ATTRIBUTES) { result = 1; break; }
        CHECK(wait == WAIT_TIMEOUT, "wait for LPAC worker");
        EXPECT(interactive || GetTickCount64() < deadline, "native sandbox deadline exceeded", WAIT_TIMEOUT);
    }

done:
    drained = !pi.hProcess || (job && drain_job(job));
    if (!drained) result = fail("Windows sandbox job did not drain", GetLastError());
    if (job) CloseHandle(job);
    if (pi.hProcess) CloseHandle(pi.hProcess);
    if (pi.hThread) CloseHandle(pi.hThread);
    if (owner) CloseHandle(owner);
    for (size_t i = 0; i < ARRAYSIZE(pipes); ++i) if (pipes[i]) CloseHandle(pipes[i]);
    if (initialized) DeleteProcThreadAttributeList(startup.lpAttributeList);
    if (startup.lpAttributeList) HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
    for (DWORD i = 0; i < cap_group_count; ++i) LocalFree(cap_groups[i]);
    for (DWORD i = 0; i < cap_count; ++i) LocalFree(cap_sids[i]);
    LocalFree(cap_groups);
    LocalFree(cap_sids);
    if (!owns_mutex && mutex && (lease || mapped || granted)) {
        DWORD wait = WaitForSingleObject(mutex, 30000);
        if (wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED) owns_mutex = TRUE;
    }
    if ((lease || mapped || granted) && !owns_mutex) {
        result = fail("wait for temporary toolchain cleanup", GetLastError());
        if (lease) { CloseHandle(lease); lease = NULL; }
    } else {
        if (lease) { CloseHandle(lease); lease = NULL; }
        if (lease_dir[0] && owns_mutex) {
            BOOL other = TRUE;
            if (!has_other_leases(lease_dir, lease_name, &other)) {
                result = fail("inspect toolchain worker leases", GetLastError());
            } else if (!other) {
                if (mapped && !DefineDosDeviceW(DDD_NO_BROADCAST_SYSTEM | DDD_EXACT_MATCH_ON_REMOVE | DDD_REMOVE_DEFINITION,
                        drive, runtime)) result = fail("remove temporary drive mapping", GetLastError());
                RemoveDirectoryW(lease_dir);
            }
        }
        if (granted && (rc = access_rule(runtime, sid, REVOKE_ACCESS, 0)) != ERROR_SUCCESS)
            result = fail("revoke prepared compiler read access", rc);
    }
    if (sid) {
        FreeSid(sid);
        hr = DeleteAppContainerProfile(profile);
        if (FAILED(hr)) result = fail("delete temporary AppContainer profile", (DWORD)hr);
    }
    if (created && drained && (rc = directory_tree(root, TRUE)) != ERROR_SUCCESS) result = fail("remove sandbox scratch and inputs", rc);
    if (owns_mutex) ReleaseMutex(mutex);
    if (mutex) CloseHandle(mutex);
    return result;
}

int wmain(int argc, WCHAR **argv) {
    if (argc == 2 && wcscmp(argv[1], L"--probe-interactive") == 0) return 0;
    if (argc == 6 && wcscmp(argv[1], L"--worker") == 0) return worker(argv[2], argv[3], argv[4], argv[5], FALSE);
    if (argc == 7 && wcscmp(argv[1], L"--worker") == 0 && wcscmp(argv[2], L"--interactive") == 0)
        return worker(argv[3], argv[4], argv[5], argv[6], TRUE);
    if (argc == 7) return launch(argv[1], argv[2], argv[3], argv[4], argv[5], wcstoul(argv[6], NULL, 10), FALSE, NULL);
    if (argc == 9 && wcscmp(argv[7], L"--interactive") == 0 && *argv[8])
        return launch(argv[1], argv[2], argv[3], argv[4], argv[5], wcstoul(argv[6], NULL, 10), TRUE, argv[8]);
    return fail("expected source, bridge, prepared runtime, compiler version, Cabal store entry, Pi PID", ERROR_INVALID_PARAMETER);
}
