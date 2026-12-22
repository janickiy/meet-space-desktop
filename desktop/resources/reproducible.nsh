; NSIS 3.0.4.1 otherwise records mtimes of its temporary archive/uninstaller.
; Loaded before generated license/MUI code, for installer and uninstaller alike.
SetDateSave off

; Show the branded welcome panel for interactive installations only.
!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_WELCOME
!macroend

; Only the installed copy may claim meetspace://. Capture this channel's old
; location before electron-builder uninstalls it and writes the new location.
!include LogicLib.nsh

!macro customInit
  Var /GLOBAL previousMeetSpaceInstall
  ReadRegStr $previousMeetSpaceInstall HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
!macroend

!macro registerMeetSpaceProtocol Key Executable PreviousDirectory
  Push $8
  Push $9
  Push $R0
  StrCpy $R0 0
  ; A failed ReadRegStr cannot distinguish a missing key from a different
  ; shell verb, a delegate handler, or a denied read. Only claim absent keys.
  System::Call 'advapi32::RegOpenKeyExW(p 0x80000001,w "${Key}",i 0,i 0x20019,*p .r8)i.r9'
  ${If} $9 = 0
    System::Call 'advapi32::RegCloseKey(p r8)'
    ReadRegStr $9 HKCU "${Key}\shell\open\command" ""
    ${If} $9 == '"$INSTDIR\${Executable}" "%1"'
      StrCpy $R0 1
    ${ElseIf} "${PreviousDirectory}" != ""
    ${AndIf} $9 == '"${PreviousDirectory}\${Executable}" "%1"'
      StrCpy $R0 1
    ${EndIf}
  ${ElseIf} $9 = 2
    ; Do not shadow a system-wide handler with a new per-user registration.
    System::Call 'advapi32::RegOpenKeyExW(p 0x80000002,w "${Key}",i 0,i 0x20019,*p .r8)i.r9'
    ${If} $9 = 0
      System::Call 'advapi32::RegCloseKey(p r8)'
    ${ElseIf} $9 = 2
      StrCpy $R0 1
    ${EndIf}
  ${EndIf}
  ${If} $R0 = 1
    WriteRegStr HKCU "${Key}" "" "URL:MeetSpace"
    WriteRegStr HKCU "${Key}" "URL Protocol" ""
    WriteRegStr HKCU "${Key}\DefaultIcon" "" '"$INSTDIR\${Executable}",0'
    WriteRegStr HKCU "${Key}\shell\open\command" "" '"$INSTDIR\${Executable}" "%1"'
  ${EndIf}
  Pop $R0
  Pop $9
  Pop $8
!macroend

!macro removeOwnedMeetSpaceProtocol Key Executable
  Push $R0
  ReadRegStr $R0 HKCU "${Key}\shell\open\command" ""
  StrCmp $R0 '"$INSTDIR\${Executable}" "%1"' 0 +2
    DeleteRegKey HKCU "${Key}"
  Pop $R0
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    !insertmacro removeOwnedMeetSpaceProtocol "Software\Classes\meetspace" "${APP_EXECUTABLE_FILENAME}"
  ${EndIf}
!macroend

!if "${APP_ID}" == "com.janickiy.meetspace.desktop.test"
!ifndef BUILD_UNINSTALLER
!include Win\COM.nsh

; Some test builds left an extra link untracked by the installer registry.
; Inspect the shell link before touching it, including when its name matches.
Function migrateLegacyMeetSpaceShortcut
  Exch $R0
  ${If} ${FileExists} "$R0\MeetSpace Test.lnk"
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
    ${If} $0 P<> 0
      ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
      ${If} $1 P<> 0
        ${IPersistFile::Load} $1 '("$R0\MeetSpace Test.lnk",0).r2'
        ${If} $2 = 0
          ${IShellLink::GetPath} $0 '(.r3,${NSIS_MAX_STRLEN},0,0).r2'
          ${If} $2 = 0
            ; The shell can return a long path even when NSIS has an 8.3 path.
            System::Call 'kernel32::GetLongPathNameW(w r3, w .r3, i ${NSIS_MAX_STRLEN}) i.r2'
            System::Call 'kernel32::GetLongPathNameW(w "$INSTDIR\${PRODUCT_FILENAME}.exe", w .r4, i ${NSIS_MAX_STRLEN}) i.r5'
            ${If} $2 > 0
            ${AndIf} $2 < ${NSIS_MAX_STRLEN}
            ${AndIf} $2 = $5
            ${AndIf} $3 == $4
              ${If} ${FileExists} "$R0\${SHORTCUT_NAME}.lnk"
                Delete "$R0\MeetSpace Test.lnk"
              ${Else}
                Rename "$R0\MeetSpace Test.lnk" "$R0\${SHORTCUT_NAME}.lnk"
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        ${IUnknown::Release} $1 ""
      ${EndIf}
      ${IUnknown::Release} $0 ""
    ${EndIf}
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
  Pop $R0
FunctionEnd
!endif
!endif

!macro customInstall
  !insertmacro registerMeetSpaceProtocol "Software\Classes\meetspace" "${APP_EXECUTABLE_FILENAME}" "$previousMeetSpaceInstall"
  !if "${APP_ID}" == "com.janickiy.meetspace.desktop.test"
    Push "$SMPROGRAMS"
    Call migrateLegacyMeetSpaceShortcut
    ${IfNot} ${isNoDesktopShortcut}
      Push "$DESKTOP"
      Call migrateLegacyMeetSpaceShortcut
    ${EndIf}
  !endif
!macroend
