class Minitart < Formula
  desc "GitHub Actions runners on your own Mac, every job in a fresh Tart VM"
  homepage "https://minitart.dev"
  # Source template only: the release renders these three identity lines for the tap.
  url "https://github.com/zurfyx/minitart/releases/download/v0.0.0/minitart-0.0.0.tar.gz"
  version "0.0.0"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "MIT"

  depends_on arch: :arm64
  depends_on :macos
  depends_on "node"

  def install
    libexec.install "src", "dashboard", "images", "firewall", "package.json", "VERSION"
    (bin/"minitart").write <<~SH
      #!/bin/sh
      exec "#{formula_opt_bin("node")}/node" "#{libexec}/src/main.ts" "$@"
    SH
    pkgshare.install "README.md", "LICENSE", "docs"
  end

  def caveats
    <<~EOS
      One command sets the rest up:
        minitart doctor --fix

      It installs Tart and Softnet from their tap if they are missing, and does
      the parts that need your password. `minitart doctor` alone only looks.
      The whole setup, step by step: #{opt_pkgshare}/docs/setup.md

      To upgrade, run `minitart upgrade`: it waits for running jobs, and upgrades
      Tart and Softnet with it. After a plain `brew upgrade`, minitart restarts
      by itself once its running jobs end. Do not run `brew services restart`
      while jobs run: it does not wait for them.
    EOS
  end

  service do
    run [opt_bin/"minitart", "start"]
    keep_alive true
    environment_variables PATH: std_service_path_env
    log_path var/"log/minitart.log"
    error_log_path var/"log/minitart.log"
  end

  test do
    assert_equal "minitart #{version}", shell_output("#{bin}/minitart --version").strip
    assert_match "minitart upgrade", shell_output("#{bin}/minitart --help")
    assert_path_exists libexec/"firewall/install.sh"
    refute_path_exists testpath/".minitart"
  end
end
