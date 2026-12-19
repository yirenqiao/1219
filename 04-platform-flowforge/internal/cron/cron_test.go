package cron

import (
	"fmt"
	"math/rand"
	"strings"
	"testing"
	"time"

	"flowforge/internal/i18n"
)

func mustParse(t *testing.T, expr string) *Schedule {
	t.Helper()
	s, err := Parse(expr)
	if err != nil {
		t.Fatalf("Parse(%q): %v", expr, err)
	}
	return s
}

func mustLoc(t *testing.T, name string) *time.Location {
	t.Helper()
	loc, err := time.LoadLocation(name)
	if err != nil {
		t.Fatalf("LoadLocation(%s): %v", name, err)
	}
	return loc
}

func TestParseValid(t *testing.T) {
	for _, expr := range []string{
		"* * * * *", "*/5 * * * *", "0 0 * * *", "0,15,30,45 9-17 * * mon-fri", "59 23 31 12 *",
		"0 0 29 2 *", "0 0 * * 7", "0 0 * * sun,SAT", "1-59/2 */3 1,15 jan-jun/2 *", "5/20 * * * *",
		"@hourly", "@daily", "@WEEKLY", "@monthly", "@yearly", "@annually", "@midnight",
		"  0   12  *  *  1  ", "0\t12\t*\t*\t1", "0 0 ? * *", "0 0 1 * ?", "0 0 * * 5-7",
	} {
		if _, err := Parse(expr); err != nil {
			t.Errorf("Parse(%q) 应该成功: %v", expr, err)
		}
	}
}

func TestParseInvalid(t *testing.T) {
	cases := map[string]string{
		"":                                      "cron_empty",
		"   ":                                   "cron_empty",
		"* * * *":                               "cron_field_count",
		"* * * * * *":                           "cron_field_count",
		"60 * * * *":                            "cron_bad_value",
		"-1 * * * *":                            "cron_bad_value",
		"* 24 * * *":                            "cron_bad_value",
		"* * 0 * *":                             "cron_bad_value",
		"* * 32 * *":                            "cron_bad_value",
		"* * * 13 *":                            "cron_bad_value",
		"* * * 0 *":                             "cron_bad_value",
		"* * * * 8":                             "cron_bad_value",
		"* * * foo *":                           "cron_bad_value",
		"* * * * mon-":                          "cron_bad_value",
		"*/0 * * * *":                           "cron_bad_step",
		"*/x * * * *":                           "cron_bad_step",
		"*/-1 * * * *":                          "cron_bad_step",
		"*/99 * * * *":                          "cron_bad_step",
		"1,,2 * * * *":                          "cron_bad_value",
		", * * * *":                             "cron_bad_value",
		"5-1 * * * *":                           "cron_bad_range",
		"1.5 * * * *":                           "cron_bad_value",
		"+5 * * * *":                            "cron_bad_value",
		"0x10 * * * *":                          "cron_bad_value",
		"１ * * * *":                             "cron_bad_value",
		"? * * * *":                             "cron_bad_value",
		"0 0 30 2 *":                            "cron_never",
		"0 0 31 4,6,9,11 *":                     "cron_never",
		"@every 5m":                             "cron_bad_macro",
		"@reboot":                               "cron_bad_macro",
		"* * * * * ; rm -rf /":                  "cron_field_count",
		strings.Repeat("1,", 300) + "1 * * * *": "cron_too_long",
	}
	for expr, code := range cases {
		_, err := Parse(expr)
		if err == nil {
			t.Errorf("Parse(%q) 应该失败", expr)
			continue
		}
		if got := i18n.Code(err); got != code {
			t.Errorf("Parse(%q) 错误码 = %s，期望 %s", expr, got, code)
		}
		for _, l := range i18n.All {
			msg := i18n.Localize(l, err)
			if msg == "" || strings.Contains(msg, "{") || strings.HasPrefix(msg, "err.") {
				t.Errorf("Parse(%q) 的 %s 文案不完整: %q", expr, l, msg)
			}
		}
	}
}

// refMatch 是与实现无关的参考判定：某个整分钟时刻是否应该触发。
func refMatch(s *Schedule, inst time.Time, loc *time.Location) bool {
	fields := func(t time.Time) bool {
		if s.minute&(1<<uint(t.Minute())) == 0 || s.hour&(1<<uint(t.Hour())) == 0 {
			return false
		}
		return s.dayMatches(t.Year(), t.Month(), t.Day())
	}
	local := inst.In(loc)
	if s.hourStar {
		return fields(local)
	}
	wall := func(t time.Time) string { return t.In(loc).Format("2006-01-02T15:04") }
	if fields(local) {
		// 重复区间里的第二次出现不触发
		second := false
		for d := 15 * time.Minute; d <= 3*time.Hour; d += 15 * time.Minute {
			if wall(inst.Add(-d)) == wall(inst) {
				second = true
			}
		}
		if !second {
			return true
		}
	}
	// 被跳过的挂钟时间顺延：inst 的挂钟时间减去跳变幅度 g 后是一个不存在的时间
	_, offNow := local.Zone()
	for back := 15 * time.Minute; back <= 3*time.Hour; back += 15 * time.Minute {
		_, offPrev := inst.Add(-back).In(loc).Zone()
		if offNow <= offPrev {
			continue
		}
		g := time.Duration(offNow-offPrev) * time.Second
		if back > g {
			break // 跳变发生在 g 之前，inst 不在顺延窗口里
		}
		// inst 处在跳变后的 g 时间内：对应的被跳过的挂钟时间
		naive := time.Date(local.Year(), local.Month(), local.Day(), local.Hour(), local.Minute(), 0, 0, time.UTC).Add(-g)
		if s.minute&(1<<uint(naive.Minute())) != 0 && s.hour&(1<<uint(naive.Hour())) != 0 && s.dayMatches(naive.Year(), naive.Month(), naive.Day()) {
			return true
		}
		break
	}
	return false
}

func refNext(s *Schedule, after time.Time, loc *time.Location, limit time.Duration) (time.Time, bool) {
	t := after.Truncate(time.Minute).Add(time.Minute)
	end := after.Add(limit)
	for !t.After(end) {
		if refMatch(s, t, loc) {
			return t, true
		}
		t = t.Add(time.Minute)
	}
	return time.Time{}, false
}

func randomField(r *rand.Rand, min, max int) string {
	switch r.Intn(7) {
	case 0, 1:
		return "*"
	case 2:
		return fmt.Sprintf("*/%d", 1+r.Intn(max-min))
	case 3:
		a := min + r.Intn(max-min+1)
		b := a + r.Intn(max-a+1)
		return fmt.Sprintf("%d-%d", a, b)
	case 4:
		a := min + r.Intn(max-min+1)
		b := a + r.Intn(max-a+1)
		return fmt.Sprintf("%d-%d/%d", a, b, 1+r.Intn(5))
	case 5:
		return fmt.Sprintf("%d,%d,%d", min+r.Intn(max-min+1), min+r.Intn(max-min+1), min+r.Intn(max-min+1))
	}
	return fmt.Sprint(min + r.Intn(max-min+1))
}

// 性质测试：Next 的结果必须与逐分钟暴力枚举一致（多个时区，包括夏令时和半小时偏移的时区）。
func TestNextMatchesBruteForce(t *testing.T) {
	zones := []string{"UTC", "Asia/Shanghai", "Asia/Kolkata", "America/New_York", "Europe/Berlin", "Australia/Lord_Howe", "America/St_Johns", "Pacific/Auckland"}
	r := rand.New(rand.NewSource(20261219))
	iterations := 400
	if testing.Short() {
		iterations = 80
	}
	checked := 0
	for i := 0; i < iterations; i++ {
		expr := strings.Join([]string{
			randomField(r, 0, 59), randomField(r, 0, 23), randomField(r, 1, 31), "*", randomField(r, 0, 6),
		}, " ")
		s, err := Parse(expr)
		if err != nil {
			continue
		}
		loc := mustLoc(t, zones[r.Intn(len(zones))])
		// 一半的起点选在夏令时切换附近
		start := time.Date(2024+r.Intn(4), time.Month(1+r.Intn(12)), 1+r.Intn(28), r.Intn(24), r.Intn(60), r.Intn(60), 0, time.UTC)
		if i%2 == 0 {
			transitions := []time.Time{
				time.Date(2025, 3, 9, 5, 0, 0, 0, time.UTC), time.Date(2025, 11, 2, 4, 0, 0, 0, time.UTC),
				time.Date(2025, 3, 30, 0, 0, 0, 0, time.UTC), time.Date(2025, 10, 26, 0, 0, 0, 0, time.UTC),
				time.Date(2025, 4, 5, 13, 0, 0, 0, time.UTC), time.Date(2025, 10, 4, 14, 0, 0, 0, time.UTC),
				time.Date(2025, 9, 27, 13, 0, 0, 0, time.UTC), time.Date(2026, 4, 4, 13, 0, 0, 0, time.UTC),
			}
			start = transitions[r.Intn(len(transitions))].Add(time.Duration(r.Intn(600)-300) * time.Minute)
		}
		cur := start
		for step := 0; step < 6; step++ {
			want, ok := refNext(s, cur, loc, 9*24*time.Hour)
			if !ok {
				break
			}
			got, gok := s.Next(cur, loc)
			if !gok || !got.Equal(want) {
				t.Fatalf("表达式 %q 时区 %s：%s 之后的下一次应为 %s，实际 %s (ok=%v)",
					expr, loc, cur.In(loc).Format(time.RFC3339), want.In(loc).Format(time.RFC3339), got.Format(time.RFC3339), gok)
			}
			checked++
			cur = got
		}
	}
	if checked < iterations {
		t.Fatalf("有效的比对次数太少: %d", checked)
	}
}

func TestNextProperties(t *testing.T) {
	r := rand.New(rand.NewSource(7))
	loc := mustLoc(t, "America/New_York")
	for i := 0; i < 300; i++ {
		expr := strings.Join([]string{randomField(r, 0, 59), randomField(r, 0, 23), randomField(r, 1, 31), randomField(r, 1, 12), randomField(r, 0, 6)}, " ")
		s, err := Parse(expr)
		if err != nil {
			continue
		}
		cur := time.Date(2025, time.Month(1+r.Intn(12)), 1+r.Intn(28), r.Intn(24), r.Intn(60), r.Intn(60), r.Intn(1e9), time.UTC)
		for step := 0; step < 5; step++ {
			next, ok := s.Next(cur, loc)
			if !ok {
				t.Fatalf("%q: Parse 通过的表达式必须能找到下一次触发", expr)
			}
			if !next.After(cur) {
				t.Fatalf("%q: Next(%s) = %s 没有严格晚于起点", expr, cur, next)
			}
			if next.Second() != 0 || next.Nanosecond() != 0 {
				t.Fatalf("%q: 触发时间 %s 不是整分钟", expr, next)
			}
			cur = next
		}
	}
}

func fmtIn(t time.Time, loc *time.Location) string { return t.In(loc).Format("2006-01-02 15:04 MST") }

func TestDSTNewYork(t *testing.T) {
	ny := mustLoc(t, "America/New_York")
	// 2025-03-09 02:00 EST → 03:00 EDT：02:30 不存在，固定钟点的任务顺延到 03:30，当天只触发一次
	s := mustParse(t, "30 2 * * *")
	got := s.NextN(time.Date(2025, 3, 8, 0, 0, 0, 0, ny), ny, 3)
	want := []string{"2025-03-08 02:30 EST", "2025-03-09 03:30 EDT", "2025-03-10 02:30 EDT"}
	for i, w := range want {
		if fmtIn(got[i], ny) != w {
			t.Errorf("30 2 * * * 第 %d 次 = %s，期望 %s", i, fmtIn(got[i], ny), w)
		}
	}
	// 每小时任务：按真实时间每小时一次，不多不少
	hourly := mustParse(t, "0 * * * *")
	got = hourly.NextN(time.Date(2025, 3, 9, 0, 30, 0, 0, ny), ny, 3)
	want = []string{"2025-03-09 01:00 EST", "2025-03-09 03:00 EDT", "2025-03-09 04:00 EDT"}
	for i, w := range want {
		if fmtIn(got[i], ny) != w {
			t.Errorf("0 * * * * 第 %d 次 = %s，期望 %s", i, fmtIn(got[i], ny), w)
		}
		if i > 0 && got[i].Sub(got[i-1]) != time.Hour {
			t.Errorf("每小时任务的间隔应为 1 小时，实际 %s", got[i].Sub(got[i-1]))
		}
	}
	// 2025-11-02 02:00 EDT → 01:00 EST：01:30 出现两次，固定钟点只在第一次触发
	fall := mustParse(t, "30 1 * * *")
	got = fall.NextN(time.Date(2025, 11, 1, 12, 0, 0, 0, ny), ny, 2)
	want = []string{"2025-11-02 01:30 EDT", "2025-11-03 01:30 EST"}
	for i, w := range want {
		if fmtIn(got[i], ny) != w {
			t.Errorf("30 1 * * * 第 %d 次 = %s，期望 %s", i, fmtIn(got[i], ny), w)
		}
	}
	// 通配小时的任务在重复的一小时里照常触发
	half := mustParse(t, "*/30 * * * *")
	got = half.NextN(time.Date(2025, 11, 2, 0, 45, 0, 0, ny), ny, 5)
	want = []string{"2025-11-02 01:00 EDT", "2025-11-02 01:30 EDT", "2025-11-02 01:00 EST", "2025-11-02 01:30 EST", "2025-11-02 02:00 EST"}
	for i, w := range want {
		if fmtIn(got[i], ny) != w {
			t.Errorf("*/30 第 %d 次 = %s，期望 %s", i, fmtIn(got[i], ny), w)
		}
	}
	// 同一天里两个钟点都落在跳过区间：只触发一次
	both := mustParse(t, "30 2,3 * * *")
	got = both.NextN(time.Date(2025, 3, 9, 0, 0, 0, 0, ny), ny, 2)
	if fmtIn(got[0], ny) != "2025-03-09 03:30 EDT" || fmtIn(got[1], ny) != "2025-03-10 02:30 EDT" {
		t.Errorf("30 2,3 * * * = %s, %s", fmtIn(got[0], ny), fmtIn(got[1], ny))
	}
}

func TestDSTBerlin(t *testing.T) {
	berlin := mustLoc(t, "Europe/Berlin")
	s := mustParse(t, "30 2 * * *")
	// 2025-03-30 02:00 CET → 03:00 CEST
	got := s.NextN(time.Date(2025, 3, 29, 12, 0, 0, 0, berlin), berlin, 2)
	if fmtIn(got[0], berlin) != "2025-03-30 03:30 CEST" || fmtIn(got[1], berlin) != "2025-03-31 02:30 CEST" {
		t.Errorf("春季切换: %s, %s", fmtIn(got[0], berlin), fmtIn(got[1], berlin))
	}
	// 2025-10-26 03:00 CEST → 02:00 CET：02:30 出现两次，只在第一次（CEST）触发
	got = s.NextN(time.Date(2025, 10, 25, 12, 0, 0, 0, berlin), berlin, 2)
	if fmtIn(got[0], berlin) != "2025-10-26 02:30 CEST" || fmtIn(got[1], berlin) != "2025-10-27 02:30 CET" {
		t.Errorf("秋季切换: %s, %s", fmtIn(got[0], berlin), fmtIn(got[1], berlin))
	}
	if got[1].Sub(got[0]) != 25*time.Hour {
		t.Errorf("秋季切换当天两次触发应相隔 25 小时，实际 %s", got[1].Sub(got[0]))
	}
	// 从第一次 02:30 之后一秒开始找：不能返回第二次 02:30
	next, _ := s.Next(got[0].Add(time.Second), berlin)
	if !next.Equal(got[1]) {
		t.Errorf("重复区间内不应再次触发: %s", fmtIn(next, berlin))
	}
}

func TestFeb29(t *testing.T) {
	s := mustParse(t, "0 0 29 2 *")
	next, ok := s.Next(time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC), time.UTC)
	if !ok || next.Format("2006-01-02") != "2028-02-29" {
		t.Errorf("下一个 2 月 29 日 = %s", next)
	}
	// 2100 年不是闰年：2096 之后要等到 2104
	next, ok = s.Next(time.Date(2096, 3, 1, 0, 0, 0, 0, time.UTC), time.UTC)
	if !ok || next.Format("2006-01-02") != "2104-02-29" {
		t.Errorf("跨过 2100 年的下一个 2 月 29 日 = %s (ok=%v)", next, ok)
	}
}

func TestDayOfMonthVsDayOfWeek(t *testing.T) {
	from := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC) // 2026-12-01 是周二
	dates := func(expr string, n int) string {
		var out []string
		for _, x := range mustParse(t, expr).NextN(from, time.UTC, n) {
			out = append(out, x.Format("01-02"))
		}
		return strings.Join(out, " ")
	}
	// 两个字段都有限定：13 日“或”周五
	if got := dates("0 0 13 * 5", 5); got != "12-04 12-11 12-13 12-18 12-25" {
		t.Errorf("13 日或周五: %s", got)
	}
	// 只限定星期
	if got := dates("0 0 * * 5", 3); got != "12-04 12-11 12-18" {
		t.Errorf("每周五: %s", got)
	}
	// 只限定日期
	if got := dates("0 0 13 * *", 2); got != "12-13 01-13" {
		t.Errorf("每月 13 日: %s", got)
	}
	// 日期字段以 * 开头（*/2）时与星期是“且”的关系（Vixie cron 的行为）
	if got := dates("0 0 */2 * 1", 3); got != "12-07 12-21 01-11" {
		t.Errorf("奇数日且周一: %s", got)
	}
	// 0 和 7 都是周日
	if dates("0 0 * * 0", 3) != dates("0 0 * * 7", 3) || dates("0 0 * * sun", 3) != dates("0 0 * * 0", 3) {
		t.Error("0、7、sun 应该等价")
	}
	if got := dates("0 0 * * 5-7", 3); got != "12-04 12-05 12-06" {
		t.Errorf("周五到周日: %s", got)
	}
	// 月末 31 日只在大月触发
	if got := dates("0 0 31 * *", 3); got != "12-31 01-31 03-31" {
		t.Errorf("每月 31 日: %s", got)
	}
}

func TestMacrosAndNormalisation(t *testing.T) {
	if mustParse(t, "@daily").String() != "@daily" || mustParse(t, "  0   0 * * *").String() != "0 0 * * *" {
		t.Error("规范化结果不符合预期")
	}
	a := mustParse(t, "@hourly").NextN(time.Unix(0, 0), time.UTC, 3)
	b := mustParse(t, "0 * * * *").NextN(time.Unix(0, 0), time.UTC, 3)
	for i := range a {
		if !a[i].Equal(b[i]) {
			t.Error("@hourly 应等价于 0 * * * *")
		}
	}
}

func TestDescribe(t *testing.T) {
	for _, expr := range []string{"*/15 9-17 * * mon-fri", "0 0 1 1 *", "30 2 13 * 5", "* * * * *"} {
		s := mustParse(t, expr)
		seen := map[string]bool{}
		for _, l := range i18n.All {
			d := s.Describe(l)
			if d == "" || strings.Contains(d, "{") || strings.Contains(d, "cron.") {
				t.Errorf("%q 的 %s 说明不完整: %q", expr, l, d)
			}
			seen[d] = true
		}
		if len(seen) != 3 {
			t.Errorf("%q 的三语说明不应相同", expr)
		}
	}
	if d := mustParse(t, "30 2 13 * 5").Describe(i18n.EN); !strings.Contains(d, "either") {
		t.Errorf("日和周都限定时应有说明: %q", d)
	}
}

func TestLoadLocation(t *testing.T) {
	for _, bad := range []string{"Mars/Phobos", "../../etc/passwd", "/etc/localtime", strings.Repeat("x", 100)} {
		if _, err := LoadLocation(bad); err == nil || i18n.Code(err) != "bad_timezone" {
			t.Errorf("LoadLocation(%q) 应返回 bad_timezone，实际 %v", bad, err)
		}
	}
	if loc, err := LoadLocation(""); err != nil || loc != time.Local {
		t.Error("空时区应为本机时区")
	}
	if _, err := LoadLocation("Asia/Tokyo"); err != nil {
		t.Error(err)
	}
}

func BenchmarkNext(b *testing.B) {
	s, _ := Parse("*/5 9-17 * * mon-fri")
	loc, _ := time.LoadLocation("America/New_York")
	t := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < b.N; i++ {
		t, _ = s.Next(t, loc)
	}
}
