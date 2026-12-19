// Package cron 解析标准 5 字段 cron 表达式并计算触发时间。
//
// 语法：分(0-59) 时(0-23) 日(1-31) 月(1-12 或 jan-dec) 周(0-7 或 sun-sat，0 和 7 都是周日)；
// 每个字段支持 *、列表 a,b、范围 a-b、步长 */n、a-b/n、a/n；另有 @hourly @daily @weekly @monthly @yearly。
//
// 语义与 Vixie cron 一致：
//   - 日和周两个字段都不是以 * 开头时，满足任意一个就触发；否则两个都要满足；
//   - 夏令时：小时字段以 * 开头的任务完全按“真实时刻”计算（跳过的钟点不触发，重复的钟点触发两次）；
//     固定钟点的任务每个日历日恰好触发一次：落在被跳过的区间里就顺延到跳变之后，落在重复区间里只在第一次触发。
package cron

import (
	"strconv"
	"strings"
	"time"

	"flowforge/internal/i18n"
)

// Schedule 是解析后的表达式。
type Schedule struct {
	expr     string
	minute   uint64 // 位 0-59
	hour     uint64 // 位 0-23
	dom      uint64 // 位 1-31
	month    uint64 // 位 1-12
	dow      uint64 // 位 0-6
	domStar  bool
	dowStar  bool
	hourStar bool
	any      [5]bool // 字段是否为单独的 *（仅用于生成说明）
}

type fieldSpec struct {
	name     string
	min, max int
	names    []string // 名称 → min 起的取值
}

var specs = [5]fieldSpec{
	{"minute", 0, 59, nil},
	{"hour", 0, 23, nil},
	{"dom", 1, 31, nil},
	{"month", 1, 12, []string{"jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"}},
	{"dow", 0, 7, []string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}},
}

var macros = map[string]string{
	"@yearly":   "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
	"@monthly":  "0 0 1 * *",
	"@weekly":   "0 0 * * 0",
	"@daily":    "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@hourly":   "0 * * * *",
}

// Parse 解析表达式；错误是 *i18n.Error。
func Parse(expr string) (*Schedule, error) {
	if len(expr) > 512 {
		return nil, i18n.E("cron_too_long")
	}
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return nil, i18n.E("cron_empty")
	}
	if strings.HasPrefix(trimmed, "@") {
		full, ok := macros[strings.ToLower(trimmed)]
		if !ok {
			return nil, i18n.E("cron_bad_macro", "value", trimmed)
		}
		s, err := Parse(full)
		if err == nil {
			s.expr = strings.ToLower(trimmed)
		}
		return s, err
	}
	fields := strings.Fields(trimmed)
	if len(fields) != 5 {
		return nil, i18n.E("cron_field_count", "count", strconv.Itoa(len(fields)))
	}
	s := &Schedule{expr: strings.Join(fields, " ")}
	targets := [5]*uint64{&s.minute, &s.hour, &s.dom, &s.month, &s.dow}
	for i, f := range fields {
		bits, err := parseField(f, specs[i])
		if err != nil {
			return nil, err
		}
		*targets[i] = bits
		s.any[i] = f == "*" || f == "?"
	}
	// 周日既可以写 0 也可以写 7
	if s.dow&(1<<7) != 0 {
		s.dow = (s.dow &^ (1 << 7)) | 1
	}
	s.hourStar = strings.HasPrefix(fields[1], "*")
	s.domStar = strings.HasPrefix(fields[2], "*") || fields[2] == "?"
	s.dowStar = strings.HasPrefix(fields[4], "*") || fields[4] == "?"
	// 2000-01-01 起向后找不到任何触发时间，说明表达式不可能成立（如 2 月 30 日）
	if _, ok := s.Next(time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC), time.UTC); !ok {
		return nil, i18n.E("cron_never")
	}
	return s, nil
}

func parseField(field string, spec fieldSpec) (uint64, error) {
	label := "@cron.field." + spec.name
	bad := func(v string) error {
		return i18n.E("cron_bad_value", "field", label, "value", v,
			"min", strconv.Itoa(spec.min), "max", strconv.Itoa(spec.max))
	}
	var bits uint64
	for _, part := range strings.Split(field, ",") {
		if part == "" {
			return 0, bad(field)
		}
		rangePart, stepPart, hasStep := strings.Cut(part, "/")
		step := 1
		if hasStep {
			n, err := strconv.Atoi(stepPart)
			if err != nil || n < 1 || n > spec.max || strings.HasPrefix(stepPart, "+") {
				return 0, i18n.E("cron_bad_step", "field", label, "value", stepPart, "max", strconv.Itoa(spec.max))
			}
			step = n
		}
		var lo, hi int
		switch {
		case rangePart == "*" || rangePart == "?":
			if rangePart == "?" && spec.name != "dom" && spec.name != "dow" {
				return 0, bad(part)
			}
			lo, hi = spec.min, spec.max
			if spec.name == "dow" {
				hi = 6 // * 不需要把 7 再算一次
			}
		case strings.Contains(rangePart, "-"):
			a, b, _ := strings.Cut(rangePart, "-")
			var ok1, ok2 bool
			lo, ok1 = parseValue(a, spec)
			hi, ok2 = parseValue(b, spec)
			if !ok1 {
				return 0, bad(a)
			}
			if !ok2 {
				return 0, bad(b)
			}
			if lo > hi {
				return 0, i18n.E("cron_bad_range", "field", label, "value", rangePart)
			}
		default:
			v, ok := parseValue(rangePart, spec)
			if !ok {
				return 0, bad(rangePart)
			}
			lo, hi = v, v
			if hasStep { // a/n 表示从 a 到最大值
				hi = spec.max
				if spec.name == "dow" {
					hi = 6
				}
			}
		}
		for v := lo; v <= hi; v += step {
			bits |= 1 << uint(v)
		}
	}
	return bits, nil
}

func parseValue(s string, spec fieldSpec) (int, bool) {
	if s == "" {
		return 0, false
	}
	for i, name := range spec.names {
		if strings.EqualFold(s, name) {
			return spec.min + i, true
		}
	}
	for _, c := range s { // 只接受纯数字，拒绝 "+5"、"-1"、"0x10"
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	if len(s) > 3 {
		return 0, false
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < spec.min || n > spec.max {
		return 0, false
	}
	return n, true
}

// String 返回规范化后的表达式。
func (s *Schedule) String() string { return s.expr }

func (s *Schedule) dayMatches(year int, month time.Month, day int) bool {
	if s.month&(1<<uint(month)) == 0 {
		return false
	}
	domOK := s.dom&(1<<uint(day)) != 0
	wd := time.Date(year, month, day, 12, 0, 0, 0, time.UTC).Weekday()
	dowOK := s.dow&(1<<uint(wd)) != 0
	if s.domStar || s.dowStar {
		return domOK && dowOK
	}
	return domOK || dowOK
}

// searchYears 是向后查找的上限：2 月 29 日相邻两次最多相隔 8 年（跨过非闰的整百年）。
const searchYears = 9

// Next 返回严格晚于 after 的下一次触发时间（按 loc 时区的挂钟时间匹配）；找不到时 ok 为 false。
func (s *Schedule) Next(after time.Time, loc *time.Location) (next time.Time, ok bool) {
	if loc == nil {
		loc = time.UTC
	}
	local := after.In(loc)
	y, m, d := local.Date()
	// 从前一天开始：固定钟点的任务在跳变日可能被顺延到下一个日历日
	day := time.Date(y, m, d-1, 0, 0, 0, 0, time.UTC)
	limit := day.AddDate(searchYears, 0, 0)
	for day.Before(limit) {
		yy, mm, dd := day.Date()
		if s.month&(1<<uint(mm)) == 0 {
			day = time.Date(yy, mm+1, 1, 0, 0, 0, 0, time.UTC)
			continue
		}
		if s.dayMatches(yy, mm, dd) {
			if t, found := s.firstInDay(yy, mm, dd, after, loc); found {
				// 跳变日的顺延结果可能晚于下一天的正常触发，取两者中较早的
				if !sameOffsetAround(yy, mm, dd, loc) {
					nd := day.AddDate(0, 0, 1)
					y2, m2, d2 := nd.Date()
					if s.dayMatches(y2, m2, d2) {
						if t2, found2 := s.firstInDay(y2, m2, d2, after, loc); found2 && t2.Before(t) {
							t = t2
						}
					}
				}
				return t, true
			}
		}
		day = day.AddDate(0, 0, 1)
	}
	return time.Time{}, false
}

// sameOffsetAround 判断某个日历日前后（各留 2 小时余量）UTC 偏移是否不变，即当天没有时区跳变。
func sameOffsetAround(y int, m time.Month, d int, loc *time.Location) bool {
	a := time.Date(y, m, d, 0, 0, 0, 0, loc).Add(-2 * time.Hour)
	b := time.Date(y, m, d+1, 0, 0, 0, 0, loc).Add(2 * time.Hour)
	_, oa := a.Zone()
	_, ob := b.Zone()
	return oa == ob
}

// firstInDay 返回指定日历日内、严格晚于 after 的最早触发时刻。
func (s *Schedule) firstInDay(y int, m time.Month, d int, after time.Time, loc *time.Location) (time.Time, bool) {
	if sameOffsetAround(y, m, d, loc) {
		// 快速路径：全天偏移固定，挂钟时间与真实时刻一一对应
		_, off := time.Date(y, m, d, 12, 0, 0, 0, loc).Zone()
		base := time.Date(y, m, d, 0, 0, 0, 0, time.UTC).Add(-time.Duration(off) * time.Second)
		if !base.Add(24 * time.Hour).After(after) {
			return time.Time{}, false
		}
		for h := 0; h < 24; h++ {
			if s.hour&(1<<uint(h)) == 0 {
				continue
			}
			hourStart := base.Add(time.Duration(h) * time.Hour)
			if !hourStart.Add(time.Hour).After(after) {
				continue
			}
			for mi := 0; mi < 60; mi++ {
				if s.minute&(1<<uint(mi)) == 0 {
					continue
				}
				t := hourStart.Add(time.Duration(mi) * time.Minute)
				if t.After(after) {
					return t.In(loc), true
				}
			}
		}
		return time.Time{}, false
	}
	// 慢速路径：当天有跳变，逐个挂钟时间解析
	var best time.Time
	found := false
	consider := func(t time.Time) {
		if t.After(after) && (!found || t.Before(best)) {
			best, found = t, true
		}
	}
	for h := 0; h < 24; h++ {
		if s.hour&(1<<uint(h)) == 0 {
			continue
		}
		for mi := 0; mi < 60; mi++ {
			if s.minute&(1<<uint(mi)) == 0 {
				continue
			}
			first, second, n, shifted := resolveWall(y, m, d, h, mi, loc)
			switch n {
			case 1:
				consider(first)
			case 2:
				consider(first)
				if s.hourStar {
					consider(second)
				}
			case 0:
				if !s.hourStar {
					consider(shifted)
				}
			}
		}
	}
	if found {
		return best.In(loc), true
	}
	return time.Time{}, false
}

// resolveWall 把挂钟时间换算成真实时刻：
// n=1 表示唯一对应；n=2 表示处在“时钟回拨”的重复区间（first 早于 second）；
// n=0 表示处在“时钟拨快”被跳过的区间，shifted 是按跳变前的偏移顺延后的时刻。
func resolveWall(y int, m time.Month, d, h, mi int, loc *time.Location) (first, second time.Time, n int, shifted time.Time) {
	wall := time.Date(y, m, d, h, mi, 0, 0, time.UTC)
	approx := time.Date(y, m, d, h, mi, 0, 0, loc)
	_, offBefore := approx.Add(-24 * time.Hour).Zone()
	_, offAfter := approx.Add(24 * time.Hour).Zone()
	valid := func(off int) (time.Time, bool) {
		t := wall.Add(-time.Duration(off) * time.Second).In(loc)
		yy, mm, dd := t.Date()
		return t, yy == y && mm == m && dd == d && t.Hour() == h && t.Minute() == mi
	}
	t1, ok1 := valid(offBefore)
	t2, ok2 := valid(offAfter)
	switch {
	case ok1 && ok2 && !t1.Equal(t2):
		if t2.Before(t1) {
			t1, t2 = t2, t1
		}
		return t1, t2, 2, time.Time{}
	case ok1:
		return t1, time.Time{}, 1, time.Time{}
	case ok2:
		return t2, time.Time{}, 1, time.Time{}
	}
	return time.Time{}, time.Time{}, 0, wall.Add(-time.Duration(offBefore) * time.Second).In(loc)
}

// NextN 返回 after 之后的 n 次触发时间。
func (s *Schedule) NextN(after time.Time, loc *time.Location, n int) []time.Time {
	out := make([]time.Time, 0, n)
	t := after
	for len(out) < n {
		next, ok := s.Next(t, loc)
		if !ok {
			break
		}
		out = append(out, next)
		t = next
	}
	return out
}

// LoadLocation 解析 IANA 时区名；空字符串表示本机时区。
func LoadLocation(name string) (*time.Location, error) {
	if name == "" {
		return time.Local, nil
	}
	if len(name) > 64 || strings.Contains(name, "..") || strings.HasPrefix(name, "/") {
		return nil, i18n.E("bad_timezone", "value", truncate(name, 64))
	}
	if name == "Local" {
		return time.Local, nil
	}
	loc, err := time.LoadLocation(name)
	if err != nil {
		return nil, i18n.E("bad_timezone", "value", name)
	}
	return loc, nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// Describe 用指定语言逐字段说明表达式的含义。
func (s *Schedule) Describe(l i18n.Lang) string {
	type field struct {
		name   string
		bits   uint64
		lo, hi int
		format func(int) string
	}
	num := func(key string) func(int) string {
		return func(n int) string { return i18n.T(l, key, i18n.P{"n": strconv.Itoa(n)}) }
	}
	fields := []field{
		{"minute", s.minute, 0, 59, func(n int) string {
			if l == i18n.EN {
				return ":" + pad2(n)
			}
			return i18n.T(l, "cron.desc.min_value", i18n.P{"n": strconv.Itoa(n)})
		}},
		{"hour", s.hour, 0, 23, num("cron.desc.hour_value")},
		{"dom", s.dom, 1, 31, num("cron.desc.dom_value")},
		{"month", s.month, 1, 12, func(n int) string { return i18n.T(l, "cron.month."+strconv.Itoa(n)) }},
		{"dow", s.dow, 0, 6, func(n int) string { return i18n.T(l, "cron.dow."+strconv.Itoa(n)) }},
	}
	var parts []string
	for i, f := range fields {
		var values string
		if s.any[i] {
			values = i18n.T(l, "cron.any."+f.name)
		} else {
			var items []string
			for v := f.lo; v <= f.hi; v++ {
				if f.bits&(1<<uint(v)) == 0 {
					continue
				}
				end := v
				for end+1 <= f.hi && f.bits&(1<<uint(end+1)) != 0 {
					end++
				}
				switch {
				case end-v >= 2:
					items = append(items, i18n.T(l, "cron.desc.range", i18n.P{"from": f.format(v), "to": f.format(end)}))
					v = end
				default:
					items = append(items, f.format(v))
				}
			}
			values = strings.Join(items, i18n.T(l, "cron.desc.list_sep"))
		}
		parts = append(parts, i18n.T(l, "cron.desc.field", i18n.P{"label": i18n.T(l, "cron.field."+f.name), "values": values}))
	}
	out := strings.Join(parts, i18n.T(l, "cron.desc.sep"))
	if !s.domStar && !s.dowStar {
		out += "\n" + i18n.T(l, "cron.desc.dom_or_dow")
	}
	return out
}

func pad2(n int) string {
	if n < 10 {
		return "0" + strconv.Itoa(n)
	}
	return strconv.Itoa(n)
}
