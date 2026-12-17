// The C endpointer as a test oracle for endpointer.ts. Built by endpointer.test.ts:
//   clang -std=c11 -I <hub>/components/app_shell/include ep_run.c <hub>/components/app_shell/hub_endpoint.c
// stdin, one sequence per line:
//   [cfg <13 fields in hub_ep_cfg_t order>;] <rms> <rms> ...
// stdout, one line per sequence:
//   <result> <t_ms> <start> <stop> <onset_at> <last_voiced_end> <floor> <peak> <judged_peak>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "hub_endpoint.h"

static char line[1 << 20];

int main(void)
{
    while (fgets(line, sizeof(line), stdin)) {
        hub_ep_cfg_t cfg = hub_ep_defaults;
        char *p = line;
        if (!strncmp(p, "cfg", 3)) {
            unsigned v[13];
            int used = 0;
            if (sscanf(p + 3, "%u %u %u %u %u %u %u %u %u %u %u %u %u ;%n", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5],
                       &v[6], &v[7], &v[8], &v[9], &v[10], &v[11], &v[12], &used) != 13) {
                fprintf(stderr, "bad cfg line\n");
                return 2;
            }
            cfg = (hub_ep_cfg_t){v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8], v[9], v[10], v[11], (uint8_t)v[12]};
            p += 3 + used;
        }
        hub_ep_t ep;
        hub_ep_init(&ep, &cfg);
        hub_ep_result_t r = HUB_EP_MORE;
        char *end;
        for (unsigned long x = strtoul(p, &end, 10); end != p; x = strtoul(p, &end, 10)) {
            p = end;
            r = hub_ep_feed(&ep, (uint32_t)x);
            if (r != HUB_EP_MORE) {
                break;
            }
        }
        uint32_t a = 0, b = 0;
        hub_ep_span(&ep, &a, &b);
        printf("%s %u %u %u %d %d %u %u %u\n", hub_ep_result_name(r), ep.t_ms, a, b, (int)ep.onset_at,
               (int)ep.last_voiced_end, (unsigned)ep.floor, (unsigned)ep.peak, (unsigned)ep.judged_peak);
    }
    return 0;
}
