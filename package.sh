#!/bin/bash

# Create a clean build directory
rm -rf build
mkdir -p build

# Copy all extension files
cp manifest.json build/
cp content.js build/
cp popup.html build/
cp popup.js build/
cp popup.css build/
cp options.html build/
cp options.js build/
cp -r icons build/

# Create the zip file
cd build
zip -r ../dumbify-extension.zip .
cd ..

echo "Extension packaged as dumbify-extension.zip"
echo "You can now upload this to the Chrome Web Store!"