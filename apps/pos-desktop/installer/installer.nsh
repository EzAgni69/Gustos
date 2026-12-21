; Restaurant data is in %LOCALAPPDATA%\Gusto POS and is never touched here.

; Reinstalling over a running POS: end the window first. The POS server notices,
; closes its database and stops; the second kill is only for a stuck one.
!macro customCheckAppRunning
  nsExec::ExecToStack 'taskkill /F /IM "Gusto POS.exe"'
  Pop $0
  Pop $1
  ${if} $0 == 0
    Sleep 7000
    nsExec::Exec 'taskkill /F /IM gusto-pos-server.exe'
    Pop $0
    Sleep 500
  ${endif}
!macroend

; Captain phones and kitchen screens connect to this program over the local network
!macro customInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="Gusto POS server"'
  Pop $0
  nsExec::Exec 'netsh advfirewall firewall add rule name="Gusto POS server" dir=in action=allow protocol=TCP remoteip=localsubnet profile=any program="$INSTDIR\resources\runtime\gusto-pos-server.exe"'
  Pop $0
!macroend

!macro customUnInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="Gusto POS server"'
  Pop $0
!macroend
