// Linux UAPI structures and commands come from the installed kernel headers.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/dqblk_xfs.h>
#include <linux/fs.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/quota.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <unistd.h>

static void fail(const char *message) { perror(message); exit(1); }
static unsigned long long number(const char *s) {
  char *end = NULL;
  errno = 0;
  unsigned long long result = strtoull(s, &end, 10);
  if (errno || !s[0] || s[0] == '-' || !end || *end) { errno = EINVAL; fail("invalid integer"); }
  return result;
}
int main(int argc, char **argv) {
  if (argc < 4 || argc > 5) return 2;
  int fd = open(argv[2], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) fail("open quota filesystem");
  struct fs_quota_statv state = { .qs_version = FS_QSTATV_VERSION1 };
  if (syscall(SYS_quotactl_fd, fd, QCMD(Q_XGETQSTATV, PRJQUOTA), 0, &state)) fail("quota state");
  if ((state.qs_flags & (FS_QUOTA_PDQ_ACCT | FS_QUOTA_PDQ_ENFD)) != (FS_QUOTA_PDQ_ACCT | FS_QUOTA_PDQ_ENFD)) {
    errno = EPERM; fail("project quota enforcement is disabled");
  }
  unsigned long long project = number(argv[3]);
  if (project < 1000000 || project > 2000000000) return 2;
  if (!strcmp(argv[1], "state") && argc == 4) {
    puts("{\"enforced\":true}"); close(fd); return 0;
  }
  if (!strcmp(argv[1], "verify")) {
    struct fsxattr attributes = {0};
    if (ioctl(fd, FS_IOC_FSGETXATTR, &attributes)) fail("project inheritance readback");
    if (attributes.fsx_projid != project || !(attributes.fsx_xflags & FS_XFLAG_PROJINHERIT)) return 1;
    puts("{\"enforced\":true,\"inheritance\":true}"); close(fd); return 0;
  }
  fs_disk_quota_t quota = {0};
  if (syscall(SYS_quotactl_fd, fd, QCMD(Q_XGETQUOTA, PRJQUOTA), project, &quota)
      && (strcmp(argv[1], "limit") || (errno != ENOENT && errno != ESRCH))) fail("quota readback");
  if (!strcmp(argv[1], "limit")) {
    if (argc != 5) return 2;
    unsigned long long bytes = number(argv[4]);
    if (bytes < 1048576 || bytes > 1000000000000ULL || bytes % 512 || bytes < quota.d_bcount * 512ULL) return 2;
    fs_disk_quota_t update = { .d_version = FS_DQUOT_VERSION, .d_flags = FS_PROJ_QUOTA,
      .d_fieldmask = FS_DQ_BHARD | FS_DQ_IHARD, .d_id = project,
      .d_blk_hardlimit = bytes / 512, .d_ino_hardlimit = 1000000 };
    if (syscall(SYS_quotactl_fd, fd, QCMD(Q_XSETQLIM, PRJQUOTA), project, &update)) fail("quota set");
    if (syscall(SYS_quotactl_fd, fd, QCMD(Q_XGETQUOTA, PRJQUOTA), project, &quota)) fail("quota verify");
    if (quota.d_blk_hardlimit != bytes / 512 || quota.d_ino_hardlimit != 1000000) return 1;
  } else if (strcmp(argv[1], "get") || argc != 4) return 2;
  printf("{\"enforced\":true,\"usedBytes\":%llu,\"limitBytes\":%llu,\"inodes\":%llu,\"inodeLimit\":%llu}\n",
    (unsigned long long)quota.d_bcount * 512, (unsigned long long)quota.d_blk_hardlimit * 512,
    (unsigned long long)quota.d_icount, (unsigned long long)quota.d_ino_hardlimit);
  close(fd);
  return 0;
}
