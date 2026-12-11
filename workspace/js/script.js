let klikken = 0;
document.getElementById('knop').addEventListener('click', e => {
  klikken++;
  e.target.textContent = `Geklikt: ${klikken}x`;
});
