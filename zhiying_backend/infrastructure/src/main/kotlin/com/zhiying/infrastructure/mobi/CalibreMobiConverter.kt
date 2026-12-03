// MOBI / AZW3 转换适配：调用 Calibre ebook-convert 将 Kindle 电子书转为 EPUB 字节流，供 EpubParser 复用解析。
package com.zhiying.infrastructure.mobi

import com.zhiying.application.error.AppException
import com.zhiying.application.error.ErrorCode
import com.zhiying.application.importbook.MobiConverter
import com.zhiying.infrastructure.config.ZhiYingProperties
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Component
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** 基于本机 Calibre ebook-convert 的转换器；每次转换在独立临时目录中执行并在结束后清理。 */
@Component
class CalibreMobiConverter(
    properties: ZhiYingProperties,
) : MobiConverter {
    private val bin = properties.`import`.ebookConvertBin
    private val timeout = properties.`import`.ebookConvertTimeout
    private val log = LoggerFactory.getLogger(javaClass)

    override fun toEpub(
        fileName: String,
        content: ByteArray,
    ): ByteArray {
        val workDir = Files.createTempDirectory("zhiying-mobi-")
        try {
            val ext = if (fileName.endsWith(".azw3", ignoreCase = true)) "azw3" else "mobi"
            val input = workDir.resolve("input.$ext")
            val output = workDir.resolve("output.epub")
            Files.write(input, content)
            runConvert(workDir, input, output)
            if (!Files.isRegularFile(output)) throw unreadable("转换完成但未生成 EPUB 文件")
            return Files.readAllBytes(output)
        } finally {
            workDir.toFile().deleteRecursively()
        }
    }

    private fun runConvert(
        workDir: Path,
        input: Path,
        output: Path,
    ) {
        val process = startProcess(workDir, input, output)
        // 异步排空合并后的输出流，避免子进程日志写满管道导致阻塞死锁
        val outputFuture = CompletableFuture.supplyAsync { process.inputStream.bufferedReader().readText() }
        val finished = process.waitFor(timeout.toMillis(), TimeUnit.MILLISECONDS)
        if (!finished) {
            process.destroyForcibly()
            throw unreadable("MOBI / AZW3 转换超时")
        }
        val stdout = runCatching { outputFuture.get(5, TimeUnit.SECONDS) }.getOrDefault("")
        if (process.exitValue() != 0) throw classifyFailure(process.exitValue(), stdout)
    }

    private fun startProcess(
        workDir: Path,
        input: Path,
        output: Path,
    ): Process =
        try {
            ProcessBuilder(bin, input.toString(), output.toString())
                .redirectErrorStream(true)
                .apply {
                    environment()["QT_QPA_PLATFORM"] = "offscreen"
                    environment()["CALIBRE_CONFIG_DIRECTORY"] = workDir.resolve("calibre-cfg").toString()
                }.start()
        } catch (e: IOException) {
            throw AppException(ErrorCode.UNREADABLE_BOOK, "未找到 MOBI 转换工具（$bin），请确认已安装 Calibre", e)
        }

    private fun classifyFailure(
        exitCode: Int,
        output: String,
    ): AppException {
        val tail =
            output
                .lineSequence()
                .filter { it.isNotBlank() }
                .toList()
                .takeLast(6)
                .joinToString(" | ")
        log.warn("ebook-convert 转换失败（exit={}）：{}", exitCode, tail)
        if (output.contains("DRM", ignoreCase = true)) {
            return unreadable("不支持带 DRM 加密保护的电子书")
        }
        return unreadable("无法转换 MOBI / AZW3 文件，文件可能已损坏或格式不受支持")
    }

    private fun unreadable(detail: String) = AppException(ErrorCode.UNREADABLE_BOOK, detail)
}
