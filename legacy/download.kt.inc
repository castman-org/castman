    // Deliberately separate from self-update. Never relax validateApkForInstall().
    suspend fun migrationIntent(): Intent = kotlinx.coroutines.withContext(Dispatchers.IO) {
        val origin = "https://download.castman.org"
        val client = http.newBuilder().followRedirects(false).build()
        val metadata = client.newCall(Request.Builder().url("$origin/api/app/latest").build()).execute().use {
            check(it.isSuccessful)
            parseLatestRelease(it.body!!.string()) ?: error("尚未发布")
        }
        val name = metadata.fileName
        require(name.matches(Regex("castman-v[0-9]+\\.[0-9]+\\.[0-9]+\\.apk")))
        require(metadata.size in 1L..(256L * 1024 * 1024))
        val dir = File(appContext.cacheDir, UPDATES_SUBDIR).apply { mkdirs() }
        val file = File.createTempFile("migration-", ".part", dir)
        try {
            client.newCall(Request.Builder().url("$origin/download/$name").build()).execute().use { response ->
                check(response.code == 200)
                response.body!!.byteStream().use { input ->
                    file.outputStream().use { output ->
                        val buffer = ByteArray(65536)
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            check(file.length() + n <= metadata.size)
                            output.write(buffer, 0, n)
                        }
                    }
                }
            }
            check(file.length() == metadata.size && computeFileSha256(file).equals(metadata.sha256, true))
            val archive = checkNotNull(getArchivePackageInfo(file.absolutePath))
            check(archive.packageName == "org.castman")
            check(PackageInfoCompat.getLongVersionCode(archive) == metadata.versionCode.toLong())
            val trusted = getInstalledSigningDigests()
            check(trusted.isNotEmpty() && trusted == extractSigningDigests(archive, file.absolutePath))
            val apk = File(dir, name)
            check(file.renameTo(apk))
            val uri = FileProvider.getUriForFile(appContext, "${appContext.packageName}.fileprovider", apk)
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } finally {
            file.delete()
        }
    }
