Pod::Spec.new do |s|
  s.name           = 'SharedFolder'
  s.version        = '1.0.0'
  s.summary        = 'The folder the share extension leaves shares in, for dohc.'
  s.description    = 'Reads and clears what the share extension kept, and names the account it may keep things for.'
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
