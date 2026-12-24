Pod::Spec.new do |s|
  s.name           = 'CaptureShortcut'
  s.version        = '1.0.0'
  s.summary        = 'Opens capture from the app icon, for dohc.'
  s.description    = 'Turns the app icon\'s capture shortcut into the dohc://capture link the app already routes.'
  s.license        = 'UNLICENSED'
  s.author         = 'dohc'
  s.homepage       = 'https://dohc.app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.swift"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
