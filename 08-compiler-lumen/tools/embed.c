/* 构建期小工具：把 web/ 目录下的静态文件生成为 C 数组，嵌入 lumen 二进制 */
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int cmp(const void *a, const void *b) { return strcmp(*(const char *const *)a, *(const char *const *)b); }

static const char *mime_of(const char *name) {
    const char *dot = strrchr(name, '.');
    if (!dot) return "application/octet-stream";
    if (strcmp(dot, ".html") == 0) return "text/html; charset=utf-8";
    if (strcmp(dot, ".js") == 0) return "text/javascript; charset=utf-8";
    if (strcmp(dot, ".css") == 0) return "text/css; charset=utf-8";
    if (strcmp(dot, ".svg") == 0) return "image/svg+xml";
    if (strcmp(dot, ".json") == 0) return "application/json; charset=utf-8";
    return "text/plain; charset=utf-8";
}

static char *names[1024];
static int count;

static void scan(const char *root, const char *sub) {
    char path[1024];
    snprintf(path, sizeof path, "%s%s%s", root, *sub ? "/" : "", sub);
    DIR *d = opendir(path);
    if (!d) return;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.') continue;
        char rel[1024];
        snprintf(rel, sizeof rel, "%s%s%s", sub, *sub ? "/" : "", de->d_name);
        char full[2048];
        snprintf(full, sizeof full, "%s/%s", root, rel);
        DIR *sd = opendir(full);
        if (sd) {
            closedir(sd);
            scan(root, rel);
        } else if (count < 1024 && strrchr(de->d_name, '.') &&
                   (strcmp(strrchr(de->d_name, '.'), ".lm") == 0 || strcmp(strrchr(de->d_name, '.'), ".json") == 0 ||
                    strcmp(strrchr(de->d_name, '.'), ".html") == 0 || strcmp(strrchr(de->d_name, '.'), ".js") == 0 ||
                    strcmp(strrchr(de->d_name, '.'), ".css") == 0)) {
            names[count] = malloc(strlen(rel) + 1);
            strcpy(names[count++], rel);
        }
    }
    closedir(d);
}

static char *fulls[1024];
static char *served[1024];
static int total;

/* 用法：embed 目录[:URL前缀] ...，例如 embed web examples:/examples */
int main(int argc, char **argv) {
    if (argc < 2) return 2;
    for (int a = 1; a < argc; a++) {
        char dir[512];
        const char *prefix = "";
        snprintf(dir, sizeof dir, "%s", argv[a]);
        char *colon = strchr(dir, ':');
        if (colon) {
            *colon = '\0';
            prefix = colon + 1;
        }
        count = 0;
        scan(dir, "");
        qsort(names, (size_t)count, sizeof(char *), cmp);
        for (int i = 0; i < count && total < 1024; i++) {
            fulls[total] = malloc(strlen(dir) + strlen(names[i]) + 2);
            sprintf(fulls[total], "%s/%s", dir, names[i]);
            served[total] = malloc(strlen(prefix) + strlen(names[i]) + 2);
            sprintf(served[total], "%s/%s", prefix, names[i]);
            total++;
        }
    }
    printf("/* 由 tools/embed.c 生成，请勿手改 */\n#include <stddef.h>\n#include <string.h>\n\n");
    for (int i = 0; i < total; i++) {
        FILE *f = fopen(fulls[i], "rb");
        if (!f) {
            fprintf(stderr, "embed: cannot read %s\n", fulls[i]);
            return 1;
        }
        printf("static const unsigned char asset_%d[] = {", i);
        int c, n = 0;
        while ((c = fgetc(f)) != EOF) {
            if (n++ % 20 == 0) printf("\n    ");
            printf("%d,", c);
        }
        printf("\n    0};\n");
        fclose(f);
    }
    printf("\nstatic const struct {\n    const char *path;\n    const unsigned char *data;\n    size_t len;\n    const char *mime;\n} assets[] = {\n");
    for (int i = 0; i < total; i++)
        printf("    {\"%s\", asset_%d, sizeof asset_%d - 1, \"%s\"},\n", served[i], i, i, mime_of(served[i]));
    printf("    {NULL, NULL, 0, NULL}};\n\n");
    printf("const char *web_asset(const char *path, size_t *len, const char **mime);\n");
    printf("const char *web_asset(const char *path, size_t *len, const char **mime) {\n"
           "    for (int i = 0; assets[i].path; i++) {\n"
           "        if (strcmp(assets[i].path, path) == 0) {\n"
           "            *len = assets[i].len;\n"
           "            *mime = assets[i].mime;\n"
           "            return (const char *)assets[i].data;\n"
           "        }\n"
           "    }\n"
           "    return NULL;\n"
           "}\n\n"
           "const char *web_asset_name(int i);\n"
           "const char *web_asset_name(int i) { return i >= 0 && i < (int)(sizeof assets / sizeof assets[0]) - 1 ? assets[i].path : NULL; }\n");
    return 0;
}
