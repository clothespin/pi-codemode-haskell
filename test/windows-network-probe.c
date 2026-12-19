/* Test helper: exit zero only when Windows blocks a connection to the test listener. */
#include <winsock2.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    char *end = NULL;
    unsigned long port = strtoul(argv[2], &end, 10);
    unsigned long address = inet_addr(argv[1]);
    if (*end || !port || port > 65535 || address == INADDR_NONE) return 2;
    WSADATA data;
    int rc = WSAStartup(MAKEWORD(2, 2), &data);
    if (rc) { fprintf(stderr, "WSAStartup: %d\n", rc); return 2; }
    SOCKET connection = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (connection == INVALID_SOCKET) {
        rc = WSAGetLastError();
    } else {
        struct sockaddr_in endpoint = { .sin_family = AF_INET, .sin_port = htons((u_short)port) };
        endpoint.sin_addr.s_addr = address;
        u_long nonblocking = 1;
        if (ioctlsocket(connection, FIONBIO, &nonblocking) != 0) rc = WSAGetLastError();
        else if (connect(connection, (struct sockaddr *)&endpoint, sizeof(endpoint)) == 0) rc = 0;
        else if ((rc = WSAGetLastError()) == WSAEWOULDBLOCK) {
            fd_set ready, errors;
            FD_ZERO(&ready); FD_SET(connection, &ready);
            FD_ZERO(&errors); FD_SET(connection, &errors);
            struct timeval timeout = {2, 0};
            int result = select(0, NULL, &ready, &errors, &timeout);
            int size = sizeof(rc);
            if (result == 0) rc = WSAETIMEDOUT;
            else if (result == SOCKET_ERROR || getsockopt(connection, SOL_SOCKET, SO_ERROR, (char *)&rc, &size) == SOCKET_ERROR)
                rc = WSAGetLastError();
        }
        closesocket(connection);
    }
    WSACleanup();
    if (rc == WSAEACCES || rc == WSAETIMEDOUT) return 0;
    fprintf(stderr, "Expected blocked TCP connection, Winsock result: %d\n", rc);
    return 1;
}
