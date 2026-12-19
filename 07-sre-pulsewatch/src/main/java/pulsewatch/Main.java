package pulsewatch;

import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.PrintStream;
import java.nio.charset.Charset;
import pulsewatch.cli.Cli;
import pulsewatch.util.ServerTuning;

/** 程序入口：所有子命令都由 Cli 处理。 */
public final class Main {
    private Main() {}

    public static void main(String[] args) {
        ServerTuning.apply();
        // 在 C / POSIX 区域设置下（容器里很常见）JDK 会把标准输出当成 ASCII，中文和日文全变成问号。
        // 所以当声明的编码表示不了中日文时改用 UTF-8；本来就能表示的（UTF-8、GBK、Shift_JIS 等）保持不变。
        Charset out = Cli.outputCharset(System.getProperty("stdout.encoding"));
        Charset err = Cli.outputCharset(System.getProperty("stderr.encoding"));
        System.setOut(new PrintStream(new FileOutputStream(FileDescriptor.out), true, out));
        System.setErr(new PrintStream(new FileOutputStream(FileDescriptor.err), true, err));
        int code = new Cli(System.out, System.err, System.getenv(), System.in).run(args);
        if (code != Cli.KEEP_RUNNING) System.exit(code);
    }
}
