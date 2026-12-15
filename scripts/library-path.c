// GHCi probes system library locations via gcc --print-file-name.
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc < 3 || strcmp(argv[argc-2], "--print-file-name")) return 1;
  const char *name = argv[argc-1];
  if (strchr(name, '/')) return 1;
  char path[512];
  snprintf(path, sizeof path, "/usr/lib/x86_64-linux-gnu/%s", name);
  puts(access(path, R_OK) == 0 ? path : name);
  return 0;
}
