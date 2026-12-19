package i18n

// messages 是全部文案：键 → [中文, 日本語, English]。各领域的文案分文件维护，启动时合并。
var messages = map[string][3]string{}

func register(group map[string][3]string) {
	for k, v := range group {
		if _, dup := messages[k]; dup {
			panic("i18n: 文案键重复: " + k)
		}
		messages[k] = v
	}
}

func init() {
	register(cronMessages)
	register(workflowMessages)
	register(engineMessages)
	register(apiMessages)
	register(cliMessages)
}
